// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Shared placement registry for the metal substrate (Phase 5 / Phase 2 of the
 * NVMe-GC-cache plan).
 *
 * The API tier runs multiple replicas (k8s/base/api.yaml: replicas: 2). Each
 * previously kept host + placement state in per-process memory, so:
 *   - a node-agent heartbeat only updated the ONE replica it hit — sibling
 *     replicas didn't know the host existed (documented inconsistency);
 *   - `projectHost` stickiness was per-replica, so two replicas could resume
 *     the SAME project on two different hosts, both persisting `.git`/workspace
 *     to the same S3 keys (split brain).
 *
 * This module moves that state to the shared Redis this API tier already runs
 * (getSharedRedis, the same connection tunnel routing + pending-login use). It
 * provides:
 *   - host registry: every replica sees every live host + its disk/cache scalars;
 *   - placement map: projectId → {hostId, tier, lastAccessAt}, so routing prefers
 *     the host that actually holds the project's snapshot locally;
 *   - per-project lease: a short-TTL fencing token acquired before a resume, so
 *     exactly one host ever runs a project at once (anti split brain).
 *
 * When Redis is absent (SHOGO_LOCAL_MODE / init failure) it degrades to an
 * in-process implementation — correct for a single replica, matching the
 * fallback pattern in pending-login-store.ts. All methods are best-effort and
 * never throw into the request path.
 */

import type { Redis } from 'ioredis'
import { getSharedRedis } from './tunnel-redis'

export type PlacementTier = 'local' | 's3' | 'cold'

/** Root-filesystem usage as a node-agent reports it (see metal-agent disk.ts). */
export interface RootDiskScalars {
  totalBytes: number
  freeBytes: number
  usedPct: number
  /** Bytes under /var/lib/docker, when the agent measured it. */
  dockerBytes?: number
}

export interface HostScalars {
  hostId: string
  meshIp: string
  agentPort: number
  region: string
  arch: string
  /** Node-agent code version (DEPLOYED_SHA). */
  agentVersion?: string
  /** Release the host's golden rootfs was last rebuilt from. Drives rollout re-warm. */
  rootfsSha?: string
  /** Commit stamped inside the golden rootfs itself. Read by the rootfs release gate. */
  rootfsRevision?: string
  capacity: { poolSize: number; memMiB: number; vcpus: number }
  load: {
    available: number
    assigned: number
    suspended: number
    fcProcs?: number
    /** Assigned-set residency split (active vs evictable); disjoint, sum to
     * `assigned`. Absent on older agents. See MetalHostRegistration.load. */
    active?: number
    evictable?: number
    /** Assigned-set liveness decomposition (app-users / agent-turns / idle-tail);
     * disjoint buckets that sum to `assigned`. Absent on older agents. */
    liveness?: { appActive: number; agentActive: number; idleTail: number }
  }
  /** NVMe cache scalars from the heartbeat (Phase 5). */
  disk?: { totalBytes: number; freeBytes: number; usedPct: number; cacheBytes: number; localCount: number }
  /**
   * The ROOT filesystem (where docker runtime images live), NOT the NVMe cache
   * above. Absent on agents that predate it — a missing value must read as "no
   * data", never as a healthy 0%.
   */
  rootDisk?: RootDiskScalars
  /** A rebuilt rootfs built beside the live one, waiting for activation. Drives the switch-over pre-warm. */
  stagedRootfs?: StagedRootfsReport
  /** The rootfs generation most recently proven not to boot (SHO-552). See RootfsRejectedReport. */
  rootfsRejected?: RootfsRejectedReport
  /** The host's last heartbeat came from an agent about to restart (control port briefly down). */
  restarting?: boolean
  lastSeenAt: number
}

/** A host's staged rootfs, as reported in its heartbeat (metal-agent self-update.ts). */
export interface StagedRootfsReport {
  /** Release the staged image was built for. */
  version: string
  /** Rootfs identity of each staged image; equal to the host's identity after activation. */
  identities: { standard: string; docker?: string }
  stagedAt?: number
  /** False when the host can't boot on the staged image: activate without a pre-warm. */
  prewarm?: boolean
  /** Pre-warmed snapshots the host holds on the staged image. */
  stagedSnapshots?: number
}

/**
 * The rootfs generation a host has most recently proven unusable (SHO-552), as
 * reported in its heartbeat. Passive: nothing in the control plane gates on it,
 * it exists so the fleet view can say WHY a host is sitting on an older
 * revision instead of the one the release pinned — the agent refuses to rebuild
 * or re-activate a generation on this list.
 */
export interface RootfsRejectedReport {
  /** Release the rejected image was built for. */
  version: string
  /** Commit stamped inside that image, when it could be read. */
  revision: string | null
  /** What went wrong, e.g. `boot probe failed: ...` or `rollback: 6/8 cold boots failed`. */
  reason: string
  /** Epoch ms the agent added it to its bad list. */
  at: number
}

export interface Placement {
  hostId: string
  tier: PlacementTier
  lastAccessAt: number
}

/**
 * Placement of a LIVE published site's microVM — the metal analog of the Knative
 * `{subdomain}.shogo.one -> published-{id}` DomainMapping. Keyed by subdomain so
 * the Cloudflare Worker's `/api/*` proxy (via the API published endpoint) can
 * resolve the owning project/host without a DB round trip on the hot path.
 */
export interface PublishedPlacement {
  projectId: string
  hostId: string
  region: string
  /** True when the published VM is pinned always-on (never idle-suspended). */
  alwaysOn: boolean
  updatedAt: number
}

/**
 * A burst host the fleet reconciler provisioned (hourly, above baseline). We
 * track these separately from baseline hosts so scale-down only ever destroys
 * reconciler-created capacity — never a monthly baseline host — and so it can
 * pick the NEWEST burst host to remove (shortest-lived = least sticky cache).
 */
export interface BurstHostRecord {
  hostId: string
  serverId: string
  region: string
  site: string
  createdAt: number
  /** Reconciler cordoned it and is waiting for it to drain before destroy. */
  drainingSince?: number
}

const HOST_TTL_MS = parseInt(process.env.METAL_HOST_TTL_MS || '90000', 10)
// Routing only prefers the host holding a local snapshot while its placement
// lives, and snapshots only resume on the host that took them. Keep placements
// well past the rollout re-warm window (48h) so a warmed project opened days
// later still lands on its snapshot. Refreshed on every open and suspend.
const PLACEMENT_TTL_S = parseInt(process.env.METAL_PLACEMENT_TTL_S || `${7 * 24 * 60 * 60}`, 10) // 7d
const LEASE_TTL_MS = parseInt(process.env.METAL_LEASE_TTL_MS || '60000', 10)
// How long a per-user "recently opened" entry lingers before it stops counting
// against the user's open cap (rolling — refreshed on every open). Default 12h:
// long enough to cover a working session, short enough that a project the user
// abandoned days ago doesn't keep occupying one of their slots.
const USER_OPEN_TTL_S = parseInt(process.env.METAL_USER_OPEN_TTL_S || `${12 * 60 * 60}`, 10)
// A workspace's running-VM set is only a cache of what the hosts run: entries
// are confirmed against the host before anything is suspended over them, so
// this just bounds how long an abandoned entry lingers in Redis.
const WORKSPACE_RUN_TTL_S = parseInt(process.env.METAL_WORKSPACE_RUN_TTL_S || `${24 * 60 * 60}`, 10)

const HOST_KEY = 'metal:host:'
const HOST_SET = 'metal:hosts'
/**
 * When a host was last seen, kept LONGER than the host key itself (SHO-666).
 * A placement outlives a heartbeat lapse: the control plane has to be able to
 * tell "this host has been gone 40s, its VMs are probably still up" from "this
 * host has been gone twenty minutes", and the live host key is gone by then.
 */
const HOST_SEEN_KEY = 'metal:hostseen:'
const HOST_DEAD_TTL_S = Math.ceil(parseInt(process.env.METAL_HOST_DEAD_MS || '600000', 10) / 1000)
const PLACE_KEY = 'metal:place:'
const PUB_PLACE_KEY = 'metal:pubplace:' // + subdomain → PublishedPlacement JSON
const LEASE_KEY = 'metal:lease:'
const CORDON_SET = 'metal:cordoned'
const BURST_HASH = 'metal:burst' // hostId → BurstHostRecord JSON
const RECONCILE_LEASE_KEY = 'metal:reconcile:leader'
const SCALE_COOLDOWN_KEY = 'metal:burst:cooldown:' // + region → epoch ms of last scale action
const USER_OPEN_KEY = 'metal:useropen:' // + userId → ZSET(member=projectId, score=openedAt ms)
const WS_RUN_KEY = 'metal:wsrun:' // + workspaceId → ZSET(member=runtimeKey, score=openedAt ms)
const WS_MEM_KEY = 'metal:wsmem:' // + workspaceId → HASH(runtimeKey → memMiB)
const WS_NOTICE_KEY = 'metal:wsnotice:' // + runtimeKey → JSON BudgetNotice, read once
const WS_NOTICE_TTL_S = 300
const WAKE_START_KEY = 'metal:wakestart:' // + runtimeKey → epoch ms the user started waiting
/** Longer than any open we would still call one wait (the guest clamps hydrate at 30 min). */
const WAKE_START_TTL_S = 30 * 60

// Compare-and-delete / compare-and-expire so only the lease holder can
// renew or release it (a stale holder must not free a re-acquired lease).
const RELEASE_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`
const RENEW_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`
// Drop a placement only while it still names the given host, so one host's
// evict/cold report can't erase the placement of a sibling that owns the key.
const CLEAR_PLACEMENT_IF_HOST_LUA = `local v = redis.call('get', KEYS[1])
if not v then return 0 end
local ok, p = pcall(cjson.decode, v)
if ok and type(p) == 'table' and p.hostId == ARGV[1] then return redis.call('del', KEYS[1]) end
return 0`
// Write a placement unless it names a different host. A host suspending a key
// that a sibling owns is running a duplicate; repointing routing at it splits
// the project across both.
const SET_PLACEMENT_UNLESS_OTHER_HOST_LUA = `local v = redis.call('get', KEYS[1])
if v then
  local ok, p = pcall(cjson.decode, v)
  if ok and type(p) == 'table' and p.hostId ~= nil and p.hostId ~= ARGV[1] then return 0 end
end
redis.call('set', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1`

/** Registry backed by shared Redis, with an in-process fallback. */
export class MetalPlacementRegistry {
  // In-process fallback state (used only when Redis is unavailable).
  private memHosts = new Map<string, HostScalars>()
  private memHostLastSeen = new Map<string, number>()
  private memPlace = new Map<string, Placement>()
  private memPubPlace = new Map<string, PublishedPlacement>()
  private memLease = new Map<string, { holder: string; expiresAt: number }>()
  private memCordoned = new Set<string>()
  private memBurst = new Map<string, BurstHostRecord>()
  private memReconcileLease: { holder: string; expiresAt: number } | null = null
  private memCooldown = new Map<string, number>()
  // userId → (projectId → openedAt ms). The in-process analog of the Redis ZSET.
  private memUserOpen = new Map<string, Map<string, number>>()
  // workspaceId → (runtimeKey → { openedAt, memMiB }). Analog of the wsrun/wsmem keys.
  private memWorkspaceRuns = new Map<string, Map<string, WorkspaceRun>>()
  private memBudgetNotices = new Map<string, { notice: unknown; expiresAt: number }>()
  private memWakeStarts = new Map<string, number>()

  constructor(private redisGetter: () => Redis | null = getSharedRedis) {}

  private redis(): Redis | null {
    try {
      return this.redisGetter()
    } catch {
      return null
    }
  }

  // --- host registry -------------------------------------------------------

  async upsertHost(h: HostScalars): Promise<void> {
    // Written before anything else: this is the only record that outlives the
    // live host key, and a placement's grace window is measured from it.
    this.memHostLastSeen.set(h.hostId, h.lastSeenAt)
    const r = this.redis()
    if (!r) {
      this.memHosts.set(h.hostId, h)
      return
    }
    try {
      const ttl = Math.ceil(HOST_TTL_MS / 1000)
      await r.set(`${HOST_KEY}${h.hostId}`, JSON.stringify(h), 'EX', ttl)
      await r.sadd(HOST_SET, h.hostId)
      await r.set(`${HOST_SEEN_KEY}${h.hostId}`, String(h.lastSeenAt), 'EX', HOST_DEAD_TTL_S).catch(() => {})
    } catch {
      this.memHosts.set(h.hostId, h)
    }
  }

  /**
   * Epoch ms this host was last seen, or null if this registry has never heard
   * of it. Survives the host dropping out of the live set, so a caller can tell
   * a 40-second heartbeat lapse from a host that is really gone (SHO-666).
   */
  async getHostLastSeen(hostId: string): Promise<number | null> {
    const mem = this.memHostLastSeen.get(hostId)
    const r = this.redis()
    if (r) {
      try {
        const v = await r.get(`${HOST_SEEN_KEY}${hostId}`)
        const shared = v === null ? null : Number(v)
        if (shared !== null && Number.isFinite(shared)) return Math.max(shared, mem ?? 0)
      } catch {
        /* fall through to the in-process record */
      }
    }
    if (mem === undefined) return null
    return Date.now() - mem > HOST_DEAD_TTL_S * 1000 ? null : mem
  }

  async listHosts(): Promise<HostScalars[]> {
    const r = this.redis()
    if (!r) {
      const cutoff = Date.now() - HOST_TTL_MS
      return [...this.memHosts.values()].filter((h) => h.lastSeenAt >= cutoff)
    }
    try {
      const ids = await r.smembers(HOST_SET)
      if (ids.length === 0) return []
      const raw = await r.mget(...ids.map((id) => `${HOST_KEY}${id}`))
      const hosts: HostScalars[] = []
      const dead: string[] = []
      raw.forEach((v, i) => {
        if (!v) {
          dead.push(ids[i]) // key expired → prune from the set
          return
        }
        try {
          hosts.push(JSON.parse(v) as HostScalars)
        } catch {
          /* skip corrupt */
        }
      })
      if (dead.length) await r.srem(HOST_SET, ...dead).catch(() => {})
      return hosts
    } catch {
      const cutoff = Date.now() - HOST_TTL_MS
      return [...this.memHosts.values()].filter((h) => h.lastSeenAt >= cutoff)
    }
  }

  // --- cordon (admin drain) ------------------------------------------------
  // A cordoned host keeps heartbeating and serving its live projects but is
  // removed from NEW-placement candidates, so it drains as projects idle →
  // suspend → resume elsewhere. Shared so every API replica honors it. No TTL:
  // a cordon persists until an admin uncordons (or the host set is cleaned up).

  async setCordon(hostId: string, cordoned: boolean): Promise<void> {
    const r = this.redis()
    if (!r) {
      cordoned ? this.memCordoned.add(hostId) : this.memCordoned.delete(hostId)
      return
    }
    try {
      cordoned ? await r.sadd(CORDON_SET, hostId) : await r.srem(CORDON_SET, hostId)
    } catch {
      cordoned ? this.memCordoned.add(hostId) : this.memCordoned.delete(hostId)
    }
  }

  async listCordoned(): Promise<string[]> {
    const r = this.redis()
    if (!r) return [...this.memCordoned]
    try {
      return await r.smembers(CORDON_SET)
    } catch {
      return [...this.memCordoned]
    }
  }

  // --- placement -----------------------------------------------------------

  /**
   * Record a host-reported placement unless the key is placed on another host.
   * Returns false when it was left alone.
   */
  async setPlacementUnlessOtherHost(projectId: string, hostId: string, tier: PlacementTier): Promise<boolean> {
    const p: Placement = { hostId, tier, lastAccessAt: Date.now() }
    const setMem = () => {
      const cur = this.memPlace.get(projectId)
      if (cur && cur.hostId !== hostId) return false
      this.memPlace.set(projectId, p)
      return true
    }
    const r = this.redis()
    if (!r) return setMem()
    try {
      const res = await r.eval(
        SET_PLACEMENT_UNLESS_OTHER_HOST_LUA,
        1,
        `${PLACE_KEY}${projectId}`,
        hostId,
        JSON.stringify(p),
        String(PLACEMENT_TTL_S),
      )
      return res === 1
    } catch {
      return setMem()
    }
  }

  async setPlacement(projectId: string, hostId: string, tier: PlacementTier): Promise<void> {
    const p: Placement = { hostId, tier, lastAccessAt: Date.now() }
    const r = this.redis()
    if (!r) {
      this.memPlace.set(projectId, p)
      return
    }
    try {
      await r.set(`${PLACE_KEY}${projectId}`, JSON.stringify(p), 'EX', PLACEMENT_TTL_S)
    } catch {
      this.memPlace.set(projectId, p)
    }
  }

  async getPlacement(projectId: string): Promise<Placement | null> {
    const r = this.redis()
    if (!r) return this.memPlace.get(projectId) ?? null
    try {
      const v = await r.get(`${PLACE_KEY}${projectId}`)
      return v ? (JSON.parse(v) as Placement) : null
    } catch {
      return this.memPlace.get(projectId) ?? null
    }
  }

  /**
   * Remove a project's placement. With `onlyIfHostId`, it's removed only while
   * it still points at that host — use it whenever the caller speaks for one
   * host (an agent's evict report, a failed assign on that host).
   */
  async clearPlacement(projectId: string, onlyIfHostId?: string): Promise<void> {
    const clearMem = () => {
      if (onlyIfHostId && this.memPlace.get(projectId)?.hostId !== onlyIfHostId) return
      this.memPlace.delete(projectId)
    }
    const r = this.redis()
    if (!r) return clearMem()
    try {
      if (onlyIfHostId) await r.eval(CLEAR_PLACEMENT_IF_HOST_LUA, 1, `${PLACE_KEY}${projectId}`, onlyIfHostId)
      else await r.del(`${PLACE_KEY}${projectId}`)
    } catch {
      clearMem()
    }
  }

  // --- published placement (subdomain → published microVM) -----------------
  // The metal analog of the Knative published DomainMapping. Longer-lived than a
  // preview placement (a live site outlives an editing session), but still TTL'd
  // so a stale mapping self-heals — the API re-resolves + re-publishes the
  // placement on the next wake.

  async setPublishedPlacement(subdomain: string, p: Omit<PublishedPlacement, 'updatedAt'>): Promise<void> {
    const rec: PublishedPlacement = { ...p, updatedAt: Date.now() }
    const r = this.redis()
    if (!r) {
      this.memPubPlace.set(subdomain, rec)
      return
    }
    try {
      await r.set(`${PUB_PLACE_KEY}${subdomain}`, JSON.stringify(rec), 'EX', PLACEMENT_TTL_S)
    } catch {
      this.memPubPlace.set(subdomain, rec)
    }
  }

  async getPublishedPlacement(subdomain: string): Promise<PublishedPlacement | null> {
    const r = this.redis()
    if (!r) return this.memPubPlace.get(subdomain) ?? null
    try {
      const v = await r.get(`${PUB_PLACE_KEY}${subdomain}`)
      return v ? (JSON.parse(v) as PublishedPlacement) : null
    } catch {
      return this.memPubPlace.get(subdomain) ?? null
    }
  }

  async clearPublishedPlacement(subdomain: string): Promise<void> {
    const r = this.redis()
    if (!r) {
      this.memPubPlace.delete(subdomain)
      return
    }
    try {
      await r.del(`${PUB_PLACE_KEY}${subdomain}`)
    } catch {
      this.memPubPlace.delete(subdomain)
    }
  }

  /**
   * Every live published placement this registry knows about. Used by the
   * orphaned-published-site reconcile sweep (a deleted project's placement is
   * still a routing entry until it's cleared). Redis TTLs already prune stale
   * entries; the in-process map is the fallback when Redis isn't configured.
   */
  async listPublishedPlacements(): Promise<Array<{ subdomain: string } & PublishedPlacement>> {
    const out = new Map<string, { subdomain: string } & PublishedPlacement>()
    for (const [subdomain, rec] of this.memPubPlace) out.set(subdomain, { subdomain, ...rec })

    const r = this.redis()
    if (r) {
      try {
        let cursor = '0'
        do {
          const [next, keys] = (await r.scan(cursor, 'MATCH', `${PUB_PLACE_KEY}*`, 'COUNT', 200)) as any
          cursor = next
          for (const fullKey of keys as string[]) {
            const raw = await r.get(fullKey)
            if (!raw) continue
            try {
              const rec = JSON.parse(raw) as PublishedPlacement
              out.set(fullKey.slice(PUB_PLACE_KEY.length), { subdomain: fullKey.slice(PUB_PLACE_KEY.length), ...rec })
            } catch {
              // A malformed entry can't be reconciled safely — leave it for the TTL.
            }
          }
        } while (cursor !== '0')
      } catch {
        // Redis blip: fall back to whatever the in-process map holds.
      }
    }
    return [...out.values()]
  }

  // --- per-project lease (anti split brain) --------------------------------

  /** Acquire the lease iff free. Returns true on success. */
  async acquireLease(projectId: string, holder: string, ttlMs = LEASE_TTL_MS): Promise<boolean> {
    const r = this.redis()
    if (!r) {
      const cur = this.memLease.get(projectId)
      const now = Date.now()
      if (cur && cur.expiresAt > now && cur.holder !== holder) return false
      this.memLease.set(projectId, { holder, expiresAt: now + ttlMs })
      return true
    }
    try {
      // SET NX PX — atomic acquire. Re-acquire by the same holder also succeeds
      // (idempotent renewal on the acquire path).
      const ok = await r.set(`${LEASE_KEY}${projectId}`, holder, 'PX', ttlMs, 'NX')
      if (ok === 'OK') return true
      const cur = await r.get(`${LEASE_KEY}${projectId}`)
      if (cur === holder) {
        await r.pexpire(`${LEASE_KEY}${projectId}`, ttlMs)
        return true
      }
      return false
    } catch {
      return true // fail open: Redis blip shouldn't block resumes on the pilot
    }
  }

  async renewLease(projectId: string, holder: string, ttlMs = LEASE_TTL_MS): Promise<boolean> {
    const r = this.redis()
    if (!r) {
      const cur = this.memLease.get(projectId)
      if (cur && cur.holder === holder) {
        cur.expiresAt = Date.now() + ttlMs
        return true
      }
      return false
    }
    try {
      const res = (await r.eval(RENEW_LUA, 1, `${LEASE_KEY}${projectId}`, holder, String(ttlMs))) as number
      return res === 1
    } catch {
      return false
    }
  }

  async releaseLease(projectId: string, holder: string): Promise<void> {
    const r = this.redis()
    if (!r) {
      const cur = this.memLease.get(projectId)
      if (cur && cur.holder === holder) this.memLease.delete(projectId)
      return
    }
    try {
      await r.eval(RELEASE_LUA, 1, `${LEASE_KEY}${projectId}`, holder)
    } catch {
      /* best-effort; TTL will reclaim it */
    }
  }

  async leaseHolder(projectId: string): Promise<string | null> {
    const r = this.redis()
    if (!r) {
      const cur = this.memLease.get(projectId)
      return cur && cur.expiresAt > Date.now() ? cur.holder : null
    }
    try {
      return await r.get(`${LEASE_KEY}${projectId}`)
    } catch {
      return null
    }
  }

  // --- burst hosts (reconciler-provisioned, hourly) ------------------------

  async recordBurstHost(rec: BurstHostRecord): Promise<void> {
    const r = this.redis()
    if (!r) {
      this.memBurst.set(rec.hostId, rec)
      return
    }
    try {
      await r.hset(BURST_HASH, rec.hostId, JSON.stringify(rec))
    } catch {
      this.memBurst.set(rec.hostId, rec)
    }
  }

  async listBurstHosts(): Promise<BurstHostRecord[]> {
    const r = this.redis()
    if (!r) return [...this.memBurst.values()]
    try {
      const all = await r.hgetall(BURST_HASH)
      const out: BurstHostRecord[] = []
      for (const v of Object.values(all)) {
        try {
          out.push(JSON.parse(v) as BurstHostRecord)
        } catch {
          /* skip corrupt */
        }
      }
      return out
    } catch {
      return [...this.memBurst.values()]
    }
  }

  async removeBurstHost(hostId: string): Promise<void> {
    const r = this.redis()
    if (!r) {
      this.memBurst.delete(hostId)
      return
    }
    try {
      await r.hdel(BURST_HASH, hostId)
    } catch {
      this.memBurst.delete(hostId)
    }
  }

  // --- reconciler leader election ------------------------------------------
  // Only ONE API replica should actuate the fleet per tick (else N replicas
  // each provision a burst host). A short-TTL SET-NX lease elects a leader;
  // it lapses if the holder dies, so leadership fails over automatically.

  async acquireReconcileLease(holder: string, ttlMs: number): Promise<boolean> {
    const r = this.redis()
    if (!r) {
      const now = Date.now()
      const cur = this.memReconcileLease
      if (cur && cur.expiresAt > now && cur.holder !== holder) return false
      this.memReconcileLease = { holder, expiresAt: now + ttlMs }
      return true
    }
    try {
      const ok = await r.set(RECONCILE_LEASE_KEY, holder, 'PX', ttlMs, 'NX')
      if (ok === 'OK') return true
      const cur = await r.get(RECONCILE_LEASE_KEY)
      if (cur === holder) {
        await r.pexpire(RECONCILE_LEASE_KEY, ttlMs)
        return true
      }
      return false
    } catch {
      // Fail CLOSED: a Redis blip must not let every replica actuate at once.
      return false
    }
  }

  // --- per-region scale cooldown (anti-flap) -------------------------------

  async getLastScaleAt(region: string): Promise<number> {
    const r = this.redis()
    if (!r) return this.memCooldown.get(region) ?? 0
    try {
      const v = await r.get(`${SCALE_COOLDOWN_KEY}${region}`)
      return v ? parseInt(v, 10) : 0
    } catch {
      return this.memCooldown.get(region) ?? 0
    }
  }

  async setLastScaleAt(region: string, ts: number): Promise<void> {
    const r = this.redis()
    if (!r) {
      this.memCooldown.set(region, ts)
      return
    }
    try {
      await r.set(`${SCALE_COOLDOWN_KEY}${region}`, String(ts))
    } catch {
      this.memCooldown.set(region, ts)
    }
  }

  // --- per-user open set (LRU cap on concurrently-open projects) -----------
  // A per-user ZSET of recently-opened projectIds, scored by open time. Shared
  // across API replicas so the "user has >N projects open → suspend the oldest"
  // cap is enforced consistently regardless of which replica served each open.
  // Entries older than USER_OPEN_TTL_S are pruned on read/write so an abandoned
  // project stops occupying a slot. Best-effort; never throws into the request
  // path (a Redis blip just means the cap isn't enforced for that open).

  /**
   * Record that `userId` just opened `projectId` (upsert its open time to now)
   * and refresh the set's TTL. Prunes entries older than the rolling window.
   */
  async recordUserOpen(userId: string, projectId: string, now: number = Date.now()): Promise<void> {
    if (!userId || !projectId) return
    const r = this.redis()
    if (!r) {
      const m = this.memUserOpen.get(userId) ?? new Map<string, number>()
      m.set(projectId, now)
      this.pruneMemUserOpen(m, now)
      this.memUserOpen.set(userId, m)
      return
    }
    try {
      const key = `${USER_OPEN_KEY}${userId}`
      const cutoff = now - USER_OPEN_TTL_S * 1000
      await r
        .multi()
        .zadd(key, String(now), projectId)
        .zremrangebyscore(key, '-inf', `(${cutoff}`)
        .expire(key, USER_OPEN_TTL_S)
        .exec()
    } catch {
      const m = this.memUserOpen.get(userId) ?? new Map<string, number>()
      m.set(projectId, now)
      this.pruneMemUserOpen(m, now)
      this.memUserOpen.set(userId, m)
    }
  }

  /**
   * The user's currently-open projects, OLDEST open first (the eviction order),
   * pruned to the rolling window.
   */
  async listUserOpen(userId: string, now: number = Date.now()): Promise<Array<{ projectId: string; openedAt: number }>> {
    if (!userId) return []
    const r = this.redis()
    const cutoff = now - USER_OPEN_TTL_S * 1000
    if (!r) {
      const m = this.memUserOpen.get(userId)
      if (!m) return []
      this.pruneMemUserOpen(m, now)
      return [...m.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([projectId, openedAt]) => ({ projectId, openedAt }))
    }
    try {
      const key = `${USER_OPEN_KEY}${userId}`
      // Prune stale first so counts/order reflect only the live window.
      await r.zremrangebyscore(key, '-inf', `(${cutoff}`).catch(() => {})
      const flat = await r.zrange(key, 0, -1, 'WITHSCORES')
      const out: Array<{ projectId: string; openedAt: number }> = []
      for (let i = 0; i < flat.length; i += 2) {
        out.push({ projectId: flat[i], openedAt: parseInt(flat[i + 1], 10) || 0 })
      }
      return out
    } catch {
      const m = this.memUserOpen.get(userId)
      if (!m) return []
      this.pruneMemUserOpen(m, now)
      return [...m.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([projectId, openedAt]) => ({ projectId, openedAt }))
    }
  }

  /** Drop a project from the user's open set (e.g. after we suspend it). */
  async removeUserOpen(userId: string, projectId: string): Promise<void> {
    if (!userId || !projectId) return
    const r = this.redis()
    if (!r) {
      this.memUserOpen.get(userId)?.delete(projectId)
      return
    }
    try {
      await r.zrem(`${USER_OPEN_KEY}${userId}`, projectId)
    } catch {
      this.memUserOpen.get(userId)?.delete(projectId)
    }
  }

  private pruneMemUserOpen(m: Map<string, number>, now: number): void {
    const cutoff = now - USER_OPEN_TTL_S * 1000
    for (const [pid, ts] of m) if (ts < cutoff) m.delete(pid)
  }

  // --- per-workspace running set (pooled compute budget) -------------------
  // The runtimes a workspace has running on metal and the memory each was
  // sized at, so admission can sum them against the workspace's tier budget
  // from any API replica. Same best-effort contract as the user open set.

  async recordWorkspaceRun(workspaceId: string, runtimeKey: string, memMiB: number, now: number = Date.now()): Promise<void> {
    if (!workspaceId || !runtimeKey) return
    const r = this.redis()
    const setMem = () => {
      const m = this.memWorkspaceRuns.get(workspaceId) ?? new Map<string, WorkspaceRun>()
      m.set(runtimeKey, { runtimeKey, openedAt: now, memMiB })
      this.memWorkspaceRuns.set(workspaceId, m)
    }
    if (!r) return setMem()
    try {
      await r
        .multi()
        .zadd(`${WS_RUN_KEY}${workspaceId}`, String(now), runtimeKey)
        .hset(`${WS_MEM_KEY}${workspaceId}`, runtimeKey, String(memMiB))
        .expire(`${WS_RUN_KEY}${workspaceId}`, WORKSPACE_RUN_TTL_S)
        .expire(`${WS_MEM_KEY}${workspaceId}`, WORKSPACE_RUN_TTL_S)
        .exec()
    } catch {
      setMem()
    }
  }

  /** The workspace's recorded running runtimes, least-recently opened first. */
  async listWorkspaceRuns(workspaceId: string): Promise<WorkspaceRun[]> {
    if (!workspaceId) return []
    const r = this.redis()
    const fromMem = () =>
      [...(this.memWorkspaceRuns.get(workspaceId)?.values() ?? [])].sort((a, b) => a.openedAt - b.openedAt)
    if (!r) return fromMem()
    try {
      const [flat, mem] = await Promise.all([
        r.zrange(`${WS_RUN_KEY}${workspaceId}`, 0, -1, 'WITHSCORES'),
        r.hgetall(`${WS_MEM_KEY}${workspaceId}`),
      ])
      const out: WorkspaceRun[] = []
      for (let i = 0; i < flat.length; i += 2) {
        const runtimeKey = flat[i]
        out.push({
          runtimeKey,
          openedAt: parseInt(flat[i + 1], 10) || 0,
          memMiB: parseInt(mem?.[runtimeKey] ?? '0', 10) || 0,
        })
      }
      return out
    } catch {
      return fromMem()
    }
  }

  async removeWorkspaceRun(workspaceId: string, runtimeKey: string): Promise<void> {
    if (!workspaceId || !runtimeKey) return
    const r = this.redis()
    this.memWorkspaceRuns.get(workspaceId)?.delete(runtimeKey)
    if (!r) return
    try {
      await r
        .multi()
        .zrem(`${WS_RUN_KEY}${workspaceId}`, runtimeKey)
        .hdel(`${WS_MEM_KEY}${workspaceId}`, runtimeKey)
        .exec()
    } catch {
      /* stale entries are re-checked against the host before they cost anything */
    }
  }

  /**
   * Leave a notice for whoever is waiting on `runtimeKey`'s open. Stored
   * shared because the open request may be answered by a different replica
   * than the one that did the admission.
   */
  async setBudgetNotice(runtimeKey: string, notice: unknown, now: number = Date.now()): Promise<void> {
    const r = this.redis()
    const setMem = () => {
      this.memBudgetNotices.set(runtimeKey, { notice, expiresAt: now + WS_NOTICE_TTL_S * 1000 })
    }
    if (!r) return setMem()
    try {
      await r.set(`${WS_NOTICE_KEY}${runtimeKey}`, JSON.stringify(notice), 'EX', WS_NOTICE_TTL_S)
    } catch {
      setMem()
    }
  }

  /**
   * Remember when a user started waiting for `runtimeKey`, if nobody has yet.
   * A slow open is several resolves (each /assign gives up after 30s and is
   * retried, often on another replica), so the first attempt is the start.
   */
  async markWakeStart(runtimeKey: string, at: number): Promise<void> {
    const r = this.redis()
    const setMem = () => {
      if (!this.memWakeStarts.has(runtimeKey)) this.memWakeStarts.set(runtimeKey, at)
    }
    if (!r) return setMem()
    try {
      await r.set(`${WAKE_START_KEY}${runtimeKey}`, String(at), 'EX', WAKE_START_TTL_S, 'NX')
    } catch {
      setMem()
    }
  }

  /** Read and clear when the user started waiting for `runtimeKey`; null if no earlier attempt failed. */
  async takeWakeStart(runtimeKey: string, now: number = Date.now()): Promise<number | null> {
    const fromMem = (): number | null => {
      const at = this.memWakeStarts.get(runtimeKey)
      this.memWakeStarts.delete(runtimeKey)
      return at !== undefined && now - at <= WAKE_START_TTL_S * 1000 ? at : null
    }
    const r = this.redis()
    if (!r) return fromMem()
    try {
      const key = `${WAKE_START_KEY}${runtimeKey}`
      const res = await r.multi().get(key).del(key).exec()
      const raw = res?.[0]?.[1] as string | null | undefined
      const at = raw ? Number(raw) : NaN
      return Number.isFinite(at) ? at : fromMem()
    } catch {
      return fromMem()
    }
  }

  /** Read and clear `runtimeKey`'s notice, so it is shown once. */
  async takeBudgetNotice<T = unknown>(runtimeKey: string, now: number = Date.now()): Promise<T | null> {
    const fromMem = (): T | null => {
      const e = this.memBudgetNotices.get(runtimeKey)
      this.memBudgetNotices.delete(runtimeKey)
      return e && e.expiresAt > now ? (e.notice as T) : null
    }
    const r = this.redis()
    if (!r) return fromMem()
    try {
      const key = `${WS_NOTICE_KEY}${runtimeKey}`
      const res = await r.multi().get(key).del(key).exec()
      const raw = res?.[0]?.[1] as string | null | undefined
      return raw ? (JSON.parse(raw) as T) : fromMem()
    } catch {
      return fromMem()
    }
  }
}

export interface WorkspaceRun {
  runtimeKey: string
  openedAt: number
  memMiB: number
}

let registry: MetalPlacementRegistry | null = null

export function getMetalPlacementRegistry(): MetalPlacementRegistry {
  if (!registry) registry = new MetalPlacementRegistry()
  return registry
}

/** Test-only: inject a registry (e.g. with a fake redis getter) or reset. */
export function _setMetalPlacementRegistry(r: MetalPlacementRegistry | null): void {
  registry = r
}

export const _leaseTtlMs = LEASE_TTL_MS
export const _userOpenTtlS = USER_OPEN_TTL_S

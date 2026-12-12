// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Node-agent configuration, resolved from the environment with sane defaults
 * for a bare-metal Linux host (the Latitude.sh pilot). Paths mirror the layout
 * that scripts/firecracker-spike/host-install.sh produces so the agent can run
 * against the exact artifacts the Phase 1 spike already validated.
 */

import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, join } from 'path'
import { DEFAULT_MIN_FAILURES, DEFAULT_ROLLBACK_RATE, DEFAULT_WATCH_MS } from './rootfs-rollback'

const env = (k: string, d: string) => process.env[k] ?? d

export type ApiWatchdogMode = 'off' | 'observe' | 'enforce'

function parseWatchdogMode(v: string): ApiWatchdogMode {
  return v === 'off' || v === 'enforce' ? v : 'observe'
}

/**
 * Stable host id the control plane keys this host's fleet entry on.
 *
 * There is deliberately NO fallback — not to `os.hostname`, not to a constant.
 * Cloud-init writes `METAL_HOST_ID` (see `envLine('METAL_HOST_ID', …)` in
 * apps/api/src/lib/metal-cloud-init.ts), so an unset value means the box was
 * provisioned by hand or from a stale template. A fallback is worse than a
 * refusal: two agents landing on the same fallback id register over each other,
 * `registerHost` keeps whichever heartbeat arrived last, and the fleet shows one
 * host where there are two — the live one's load/disk/capacity overwritten by
 * the other's on every 30s heartbeat. Returns '' when unset; `assertHostId`
 * is what turns that into a boot failure.
 */
export function readHostId(env: NodeJS.ProcessEnv = process.env): string {
  return (env.METAL_HOST_ID ?? '').trim()
}

/**
 * Require a host id before the agent does anything host-visible. Called from the
 * server entrypoint so a misprovisioned box exits at boot, by name, instead of
 * registering under a guess and merging itself into another host's series.
 */
export function assertHostId(cfg: Pick<MetalConfig, 'hostId'> = config): void {
  if (cfg.hostId) return
  throw new Error(
    'METAL_HOST_ID is not set: this host cannot identify itself to the control plane. ' +
      'Cloud-init writes METAL_HOST_ID into the agent env file; a host without it is ' +
      'misprovisioned. Set METAL_HOST_ID in the agent env (e.g. /etc/metal-agent.env) and ' +
      'restart — there is no hostname fallback, by design.',
  )
}

/** Where host-install.sh drops firecracker + kernel + rootfs. */
export const WORK = env('METAL_WORK', '/opt/fc-spike')

/** Directory the node-agent code is installed in (holds src/ + DEPLOYED_SHA). */
const AGENT_DIR = env('METAL_AGENT_DIR', '/opt/metal-agent')

/**
 * Running agent version. METAL_AGENT_VERSION wins; otherwise the DEPLOYED_SHA
 * file the deployer stamps. Used both as the self-update comparison key and as a
 * heartbeat field so the control plane can see fleet version skew. 'unknown' on
 * a dev checkout (never equals a published version → never mis-triggers).
 */
function readAgentVersion(): string {
  const explicit = process.env.METAL_AGENT_VERSION
  if (explicit) return explicit
  try {
    return readFileSync(join(AGENT_DIR, 'DEPLOYED_SHA'), 'utf8').trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * A VM class selects which golden rootfs/kernel/sizing a microVM boots with.
 * 'standard' is every VM today (unchanged). 'docker' is the Tier 2
 * Docker-capable class validated in the Phase 0 spike
 * (docs/runbooks/docker-project-class-phase0-spike.md) — same kernel, a
 * layered rootfs with dockerd + compose, and a second persistent data drive
 * for /var/lib/docker.
 */
export type VmClass = 'standard' | 'docker'

export interface VmClassConfig {
  vmClass: VmClass
  kernel: string
  baseRootfs: string
  vcpus: number
  memMiB: number
  /** Warm-pool target for this class specifically (0 = never pre-boot). */
  poolSize: number
  /**
   * Size (MiB) of the second virtio-blk drive mounted at /var/lib/docker in
   * the guest. 0 = no second drive (the class runs off the rootfs alone).
   */
  dataDriveMiB: number
}

/**
 * Docker-class overrides. Unset METAL_DOCKER_ROOTFS is the "this host does not
 * support the docker class" signal (see `isVmClassSupported`) — every other
 * docker.* setting falls back to the standard value so a host that HAS opted
 * in only needs to set the rootfs + pool size to get going.
 *
 * Kernel intentionally defaults to the SAME kernel as standard: the Phase 0
 * spike found the stock CI kernel (vmlinux-6.1.102) needs zero changes for
 * dockerd (overlay2, cgroup v2, bridge/veth, iptables-legacy all work) — only
 * the rootfs differs.
 */
const dockerClass: VmClassConfig = {
  vmClass: 'docker',
  kernel: env('METAL_DOCKER_KERNEL', env('METAL_KERNEL', `${WORK}/img/vmlinux`)),
  baseRootfs: env('METAL_DOCKER_ROOTFS', ''),
  vcpus: parseInt(env('METAL_DOCKER_VCPUS', env('METAL_VCPUS', '2')), 10),
  memMiB: parseInt(env('METAL_DOCKER_MEM_MIB', env('METAL_MEM_MIB', '1024')), 10),
  poolSize: parseInt(env('METAL_DOCKER_POOL_SIZE', '0'), 10),
  // 20 GiB default — enough for a handful of compose services' image layers +
  // volumes without paying that cost on every non-docker VM's rootfs CoW.
  dataDriveMiB: parseInt(env('METAL_DOCKER_DATA_DRIVE_MIB', '20480'), 10),
}

/**
 * The shared read-only stack-cache drive: bun's tarball cache for the heavy tech
 * stacks (expo-app, expo-three) that used to be baked into the runtime image.
 * Built beside the rootfs image and attached read-only to every VM on the host,
 * so one host page cache serves every project's `bun install` instead of every
 * VM carrying ~1.5 GB of trees in its own rootfs (SHO-650).
 */
export const STACK_CACHE_FILE = 'stack-cache.ext4'

/** `imagePath`'s generation suffix, mirrored onto the cache that pairs with it. */
export function rootfsGenerationSuffix(imagePath: string): string {
  return /\.(staged|prev|failed)$/.exec(imagePath)?.[0] ?? ''
}

/**
 * The stack-cache file that belongs with `imagePath`.
 *
 * The cache is anchored on the LIVE file (`liveStackCache`) and only inherits
 * the image's generation suffix, because the docker class's golden image can sit
 * in another directory while both classes share one cache drive. An image X that
 * is staged/previous/failed therefore resolves to cache X — never to the live
 * one, which belongs to a different rootfs generation.
 */
export function stackCacheGeneration(liveStackCache: string, imagePath: string): string {
  const suffix = rootfsGenerationSuffix(imagePath)
  return suffix ? join(dirname(liveStackCache), `${basename(liveStackCache)}${suffix}`) : liveStackCache
}

/**
 * This host's stack cache: `METAL_STACK_CACHE`, else the file beside the standard
 * golden image, and only when it is actually there. Null (no drive) is the
 * normal state of a host that has not built one yet — every install is then cold,
 * which is what every host did before SHO-650.
 */
function resolveStackCache(): string | null {
  const explicit = process.env.METAL_STACK_CACHE
  if (explicit) return explicit
  const p = join(dirname(env('METAL_ROOTFS', `${WORK}/img/rootfs.ext4`)), STACK_CACHE_FILE)
  return existsSync(p) ? p : null
}

export const config = {
  work: WORK,
  fcBin: env('METAL_FC_BIN', `${WORK}/bin/firecracker`),
  kernel: env('METAL_KERNEL', `${WORK}/img/vmlinux`),
  /** Read-only golden rootfs. Each VM gets a writable per-VM copy. */
  baseRootfs: env('METAL_ROOTFS', `${WORK}/img/rootfs.ext4`),
  /**
   * Shared read-only stack-cache drive (see `STACK_CACHE_FILE`), attached to
   * every VM of every class. Holds the bun tarball cache for expo-app /
   * expo-three, which used to be prewarmed into the runtime image and cost every
   * VM ~1.5 GB of rootfs (SHO-650). `METAL_STACK_CACHE` overrides the path;
   * otherwise it is the sibling of the standard golden image, and only when that
   * file exists. Absent → null → no drive: guests install cold, exactly as they
   * did before this existed.
   */
  stackCache: resolveStackCache(),
  /**
   * Size (MiB) of the per-VM workspace drive (see data-drive.ts), attached to
   * every VM regardless of class. The guest's fc-init mounts it by label and
   * puts /app/workspace and the package caches on it, so project data no longer
   * competes with the golden image for the rootfs's few GiB of headroom.
   * Sparse, so the logical size costs nothing until written. 0 = no drive: the
   * workspace stays on the rootfs, exactly as before this existed.
   */
  workspaceDriveMiB: parseInt(env('METAL_WORKSPACE_DRIVE_MIB', '0'), 10),
  /**
   * Hard cap (MiB) on a per-project workspace drive a control-plane request may
   * grow to (SHO-349). The API already clamps by plan tier; this is the host's
   * own backstop so one bad request can't hand out a drive the box can't hold.
   */
  workspaceDriveMaxMiB: parseInt(env('METAL_WORKSPACE_DRIVE_MAX_MIB', '204800'), 10),
  /** Scratch dir for per-VM sockets, rootfs copies, serial logs. */
  runDir: env('METAL_RUN', `${WORK}/run`),
  /** Where snapshots (vmstate + mem) are written. */
  snapDir: env('METAL_SNAP', `${WORK}/snapshots`),

  /** Guest port the pool-agent / agent-runtime listens on. */
  guestPort: parseInt(env('METAL_GUEST_PORT', '8080'), 10),

  /**
   * Optional kernel `init=` override. Empty = use the rootfs's default init
   * (systemd, for the baked agent-runtime image). For the pool-agent e2e we
   * point it at a tiny init that mounts /proc+/sys and execs the agent, which
   * bypasses systemd/networkd (so the kernel ip= config is never flushed) and
   * boots in tens of ms.
   */
  guestInit: env('METAL_GUEST_INIT', ''),

  /** Default microVM sizing. Production hosts set METAL_MEM_MIB=4096 (above
   * the `micro` instance-size 2Gi); the 1024 default is local-dev only. */
  vcpus: parseInt(env('METAL_VCPUS', '2'), 10),
  memMiB: parseInt(env('METAL_MEM_MIB', '1024'), 10),

  /** Warm pool target size. */
  poolSize: parseInt(env('METAL_POOL_SIZE', '1'), 10),

  /**
   * Max VMs the warm pool boots in parallel while filling to target. Bounds the
   * startup thundering herd (40 simultaneous FC spawns saturate TAP setup + CPU
   * and time out on the API socket); the remainder fill in subsequent batches.
   */
  poolBootConcurrency: parseInt(env('METAL_POOL_BOOT_CONCURRENCY', '8'), 10),

  /** Node-agent HTTP listen. */
  listenHost: env('METAL_LISTEN_HOST', '0.0.0.0'),
  listenPort: parseInt(env('METAL_LISTEN_PORT', '9900'), 10),

  /**
   * /30 base for per-VM point-to-point TAP subnets. VM N gets:
   *   host  = 172.16.(N*4 >> 8).(N*4 & 255)+1
   *   guest = ...+2
   * A /30 per VM keeps guests isolated from each other on the host.
   */
  tapCidrBase: env('METAL_TAP_BASE', '172.16.0.0'),

  /** Health probe tuning. */
  healthRetries: parseInt(env('METAL_HEALTH_RETRIES', '600'), 10),
  healthIntervalMs: parseInt(env('METAL_HEALTH_INTERVAL_MS', '50'), 10),

  /**
   * Mesh registration (Phase 2c/4). On startup the node-agent announces itself
   * to the control plane (apps/api) so `metal` pod-mode can route projects to
   * this host over the WireGuard mesh. All optional: with no controlPlaneUrl
   * the agent runs standalone (local e2e / pre-mesh).
   */
  controlPlaneUrl: env('METAL_CONTROL_PLANE_URL', ''),
  registerToken: env('METAL_REGISTER_TOKEN', ''),
  /** Stable host identity + the mesh IP the control plane should dial. */
  hostId: readHostId(),
  meshIp: env('METAL_MESH_IP', env('METAL_LISTEN_HOST', '0.0.0.0')),
  region: env('METAL_REGION', 'us'),
  /** Re-announce interval (also serves as a liveness heartbeat). */
  registerIntervalMs: parseInt(env('METAL_REGISTER_INTERVAL_MS', '30000'), 10),
  /**
   * Enables `POST /e2e/fault` (kill a VM's Firecracker process, drop a
   * suspended project's snapshot) for the staging durability e2e. Never set on
   * production hosts.
   */
  e2eFaults: env('METAL_E2E_FAULTS', '') === '1',

  /**
   * Public per-VM port-forwarding (the pre-mesh data path). When the control
   * plane can't route the private TAP guest IPs (e.g. OKE VCN-native pods that
   * only have internet egress), the node-agent DNATs a host public port to each
   * assigned guest's :guestPort and returns http://{publicHost}:{port} instead
   * of the private guest URL. Locked to `fwdAllowCidr` so only the control
   * plane's egress IP can reach the forwarded ports.
   *   publicHost empty → disabled (return the private guest URL, mesh mode).
   */
  publicHost: env('METAL_PUBLIC_HOST', ''),
  fwdPortBase: parseInt(env('METAL_FWD_PORT_BASE', '20000'), 10),
  fwdPortSpan: parseInt(env('METAL_FWD_PORT_SPAN', '1000'), 10),
  /** Source CIDR(s) allowed to reach forwarded ports, comma-sep. Empty = any. */
  fwdAllowCidr: env('METAL_FWD_ALLOW_CIDR', ''),

  /**
   * How long a just-freed forward port stays out of the allocator before it can
   * be handed to another project (SHO-699). Removing the iptables rule does not
   * drop existing conntrack entries, and the API holds a resolved runtime URL
   * for `METAL_URL_CACHE_TTL_MS` (15s by default) — so an immediately reused
   * port can keep delivering a previous tenant's traffic to the new one. 120s is
   * comfortably longer than both. `0` disables the quarantine (not advised).
   */
  fwdPortQuarantineMs: parseInt(env('METAL_FWD_PORT_QUARANTINE_MS', '120000'), 10),

  /**
   * Source CIDR(s) allowed to reach the agent's OWN control port, comma-sep.
   * Empty = no packet filter (the METAL_AUTH_MODE bearer still applies).
   *
   * Defense in depth under the bearer, not a replacement for it: this is what
   * still holds if a route is added without auth, or a host boots with an env
   * file that predates the token. Loopback and the guest TAP supernet are
   * always allowed regardless of this value — see control-firewall.ts.
   */
  ctrlAllowCidr: env('METAL_CTRL_ALLOW_CIDR', ''),

  // --- Phase 3: snapshot lifecycle ------------------------------------------

  /**
   * Suspend-on-idle. An assigned VM with no activity for this long is
   * quiesced + snapshotted (host RAM freed) by the reaper loop. 0 disables
   * auto-suspend (VMs stay resident until explicitly /suspend'd).
   */
  idleSuspendMs: parseInt(env('METAL_IDLE_SUSPEND_MS', '0'), 10),
  /**
   * Busy-idle ceiling. A guest that keeps reporting `busy` (or a leaked
   * `activeStreams`) is never idle-suspended, so it never rotates onto a fixed
   * image and holds host RAM forever. Past this long with no *user* activity —
   * no app request, no agent turn — the reaper suspends it anyway. 0 disables
   * the ceiling. Only guests that report per-class activity are eligible: for an
   * older guest the only signal is the catch-all, which our own export sweeps
   * move, so idle cannot be told from used.
   */
  busyIdleCeilingMs: parseInt(env('METAL_BUSY_IDLE_CEILING_MS', String(6 * 60 * 60_000)), 10),
  /** How often the reaper scans assigned VMs for idleness. */
  reapIntervalMs: parseInt(env('METAL_REAP_INTERVAL_MS', '15000'), 10),
  /**
   * Most VMs one reaper pass suspends, longest-idle first. Each suspend is a
   * backup + snapshot; when the window drops from relaxed to aggressive, a host
   * holding hours of idle tail would otherwise spend one pass on all of it.
   * 0 = no cap.
   */
  reapMaxPerPass: parseInt(env('METAL_REAP_MAX_PER_PASS', '20'), 10),
  /**
   * Most quarantine writes (`conflict/`) one project may make per UTC day, all
   * kinds together. Over the cap nothing is written and the caller is told the
   * bytes are not saved, so a VM cannot be destroyed on the strength of a copy
   * that does not exist. One VM retrying a recycle that could never succeed
   * wrote 10,391 identical 525 MB copies in six days (SHO-584); 24 is a few
   * hours of genuine incidents, not a loop. 0 disables quarantine entirely.
   */
  quarantineDailyCap: parseInt(env('METAL_QUARANTINE_DAILY_CAP', '24'), 10),
  /**
   * Rootfs rollout. A VM still on a superseded image is rotated onto the new
   * one once it has been idle this long, whatever the idle-suspend window
   * (always-on VMs included). 0 disables rotation.
   */
  rolloutIdleMs: parseInt(env('METAL_ROLLOUT_IDLE_MS', String(15 * 60_000)), 10),
  /** A superseded VM that never goes idle is rotated anyway this long after its image was replaced, between agent turns. */
  rolloutDeadlineMs: parseInt(env('METAL_ROLLOUT_DEADLINE_MS', String(24 * 60 * 60_000)), 10),
  /** The control plane's per-host VM cap (its METAL_MAX_VMS_PER_HOST). */
  maxVmsPerHost: parseInt(env('METAL_MAX_VMS_PER_HOST', '80'), 10),
  /** Above this % of `maxVmsPerHost` assigned, use the aggressive idle window regardless of region. */
  idleHostGuardPct: parseInt(env('METAL_IDLE_HOST_GUARD_PCT', '80'), 10),

  // --- "ready to suspend" bucket (SHO-444) ----------------------------------
  //
  // An idle VM stays resident (instant resume) but counts as free capacity, and
  // is suspended early only when an assign/resume on this host needs the room.
  // These knobs define "needs the room". Defaults are deliberately inert: prod
  // behaviour changes only through the active-load accounting until someone
  // tunes them.

  /**
   * Resident-VM count cap for the eviction trigger. 0 = no count cap, which is
   * the default on purpose: production hosts already hold ~200 resident VMs
   * each, so a cap anywhere near `METAL_MAX_VMS_PER_HOST` (80) would mass-evict
   * on the first assign. Set it on a host whose real limit is a slot count.
   */
  maxResidentVmsPerHost: parseInt(env('METAL_MAX_RESIDENT_VMS_PER_HOST', '0'), 10),
  /**
   * Host RAM kept free when deciding a host is full: an assign that would leave
   * less than this available evicts first. Defaults to 10% of MemTotal, because
   * the kernel, the page cache and the next VM's own boot all need headroom —
   * filling MemAvailable to zero is how a host starts OOM-killing firecracker
   * processes. 0 disables the memory trigger (the count cap still applies).
   */
  evictMemReserveMiB: parseInt(env('METAL_EVICT_MEM_RESERVE_MIB', '0'), 10),
  /** Most VMs one assign/resume may evict to make room. */
  evictMaxPerAssign: parseInt(env('METAL_EVICT_MAX_PER_ASSIGN', '3'), 10),
  /**
   * The reaper keeps this many VMs' worth of room free, so most assigns never
   * pay for an on-demand eviction (a backup + snapshot on the incoming open's
   * path). 0 disables the proactive pass.
   */
  evictHeadroomSlots: parseInt(env('METAL_EVICT_HEADROOM_SLOTS', '2'), 10),
  /**
   * Back up source of a VM resident this long with user activity since its last
   * backup (pool.exportAllSource). Matters once the relaxed idle window keeps
   * VMs up for hours. 0 disables.
   */
  sourceBackupIntervalMs: parseInt(env('METAL_SOURCE_BACKUP_INTERVAL_MS', '1800000'), 10),

  /**
   * Guest serial-log error watcher. In-guest failures (TLS "certificate is not
   * yet valid" from resume clock-skew, provider/connection errors, inference
   * retries) only land in the per-VM serial console file — the guest's own OTLP
   * export is best-effort and a broken guest often can't ship its own logs. The
   * always-running host agent tails those files, matches known failure
   * signatures, and re-emits them as host-side ERROR/WARN logs (journald ->
   * otelcol-metal -> SigNoz) + counters, so guest-side breakage is centrally
   * visible and alertable. Set METAL_SERIAL_WATCH=0 to disable.
   */
  serialWatch: env('METAL_SERIAL_WATCH', '1') !== '0',
  /** How often to poll live serial logs for newly-appended lines. */
  serialWatchIntervalMs: parseInt(env('METAL_SERIAL_WATCH_INTERVAL_MS', '10000'), 10),
  /** Max bytes read per serial file per tick (skips ahead if a file grew more). */
  serialWatchMaxReadBytes: parseInt(env('METAL_SERIAL_WATCH_MAX_READ_KB', '256'), 10) * 1024,
  /** Min gap between emitted lines for the same project+category (metrics still count every match). */
  serialWatchEmitThrottleMs: parseInt(env('METAL_SERIAL_WATCH_THROTTLE_MS', '60000'), 10),

  /**
   * Best-effort guest lifecycle hooks the node-agent calls around a
   * snapshot/restore, so the guest's project API sidecars are never frozen
   * mid-flight:
   *   POST {agentUrl}/pool/quiesce    (pre-snapshot: stop sidecars, free ports)
   *   POST {agentUrl}/pool/rehydrate  (post-restore: restart them)
   * A 404/timeout is tolerated (older guests / runtimes that opt out). Quiesce
   * allows for the guest's 5s SIGTERM grace plus waiting for the port.
   */
  quiesceTimeoutMs: parseInt(env('METAL_QUIESCE_TIMEOUT_MS', '12000'), 10),
  rehydrateTimeoutMs: parseInt(env('METAL_REHYDRATE_TIMEOUT_MS', '5000'), 10),

  /**
   * API health watchdog. A runtime whose project API sidecar has been
   * unhealthy (crashed, or stuck starting/restarting) for
   * `apiUnhealthyRecycleMs`, with no agent turn in flight, is recycled: backed
   * up, then stopped without a snapshot so the next open cold-boots clean.
   *   off     — no tracking action
   *   observe — log + count what WOULD be recycled (default)
   *   enforce — recycle
   * At most one attempt per runtime per hour and two per day.
   */
  apiWatchdogMode: parseWatchdogMode(env('METAL_API_WATCHDOG', 'observe')),
  apiUnhealthyRecycleMs: parseInt(env('METAL_API_UNHEALTHY_RECYCLE_MS', '600000'), 10),
  /**
   * Cold-start workspace hydration: how long the agent waits for the guest to
   * extract + accept the durable source backup streamed to `/pool/hydrate`.
   * Generous because the guest extracts the tar synchronously before responding
   * (the subsequent rebuild is async and not covered by this timeout).
   */
  hydrateTimeoutMs: parseInt(env('METAL_HYDRATE_TIMEOUT_MS', '60000'), 10),
  /**
   * Per-export budget when asking a mute-but-running guest to export before it
   * is discarded. Past this the host reads the workspace off the VM's disk
   * instead, so it bounds how long a reprovisioning open waits on a wedged guest.
   */
  rescueGuestTimeoutMs: parseInt(env('METAL_RESCUE_GUEST_TIMEOUT_MS', '20000'), 10),
  /**
   * Extra hydrate budget per MiB of archive, on top of `hydrateTimeoutMs`.
   *
   * A single flat timeout has to be either too tight for a large archive or
   * uselessly slack for the p50 (0.7 MB). The typical cold boot is fast — a
   * guest pulls from the bucket at 27–40 MB/s — but the rate is bimodal, not
   * merely variable: repeated pulls of one object measured 28.7, 3.0, 3.0 and
   * 32 MB/s, and on one of those the host reading the same object at the same
   * moment saw the same collapse. So a slow patch is the object store or the
   * path to it, and it arrives without warning.
   *
   * That makes the budget a bet on throughput we do not reliably have. At
   * 120 ms/MiB it assumed 8.3 MiB/s, which a 3 MB/s patch misses for anything
   * over ~280 MiB — and hydrate is fail-closed, so an expired budget is not a
   * slow boot but a project that cannot open. 400 ms/MiB assumes ~2.5 MiB/s
   * and covers the largest real project (1.9 GB) in about 14 minutes, inside
   * the 30-minute ceiling the guest clamps to.
   *
   * The cost is that a genuinely stalled transfer now takes the full budget to
   * fail, because the host cannot see byte progress and so cannot tell slow
   * from stuck. Distinguishing them means stall detection in the guest's curl
   * (`--speed-limit`/`--speed-time`), which lives in the runtime image and
   * therefore needs a rootfs rebuild; waiting longer is the price of not
   * forcing one. Better still is to stop the guest doing the long-haul fetch
   * at all — the host reaches the bucket at 36–60 MB/s and the guest reaches
   * the host at 72 MB/s.
   */
  hydrateTimeoutPerMiBMs: parseInt(env('METAL_HYDRATE_TIMEOUT_PER_MIB_MS', '400'), 10),

  /**
   * Floor for pulling a VM's git history out of the guest (`/pool/export-repo`
   * and the bundle routes), before the per-MiB term below is added.
   *
   * This used to be the hydrate timeout, and that is the wrong order of
   * magnitude for this side of the pipe. A hydrate is one archive transfer; a
   * repo export is that transfer *plus* the work the guest must do first, in
   * order, before it can answer: a bounded pre-export git flush, a bounded wait
   * on the LFS push, and a full `git bundle`/`pack` of the whole history. Those
   * two guest-side allowances alone can consume 40 s of a 60 s deadline —
   * leaving 20 s for the pack and the bytes.
   *
   * On 2026-12-04 that was 52 failed exports in 24 hours and zero successes for
   * one `latitude-dal-1` workspace, which had therefore never had its git
   * captured durably, while the same host shipped a 766 MB archive every 30
   * minutes inside 60 s. So 60 s is not too small for bytes; it is too small for
   * the extra work this route does. 10 minutes is ~1.5x the largest legal
   * archive (`REPO_MAX_BYTES`, 4 GiB) at the 6.8 MB/s that fits in it, and
   * stays well inside the backoff the sweep already applies to a failing repo.
   *
   * Unlike hydrate nothing here is fail-closed on a user's open — a longer
   * deadline costs a sweep slot on a wedged guest, not a project that cannot
   * load — so this can afford to be generous where hydrate has to be careful.
   */
  repoExportTimeoutMs: parseInt(env('METAL_REPO_EXPORT_TIMEOUT_MS', '600000'), 10),

  /**
   * Extra repo-export budget per MiB of the last archive this VM exported,
   * on top of `repoExportTimeoutMs`.
   *
   * Only known once a VM has exported once, so a first export — and every
   * export after a resume, which forgets the size — gets the floor. Same rate
   * as `hydrateTimeoutPerMiBMs` and for the same reason: host and guest are on
   * the same link, and the throughput there is bimodal rather than merely
   * variable (measured 28.7, 3.0, 3.0 and 32 MB/s on one host). 400 ms/MiB
   * assumes ~2.5 MiB/s. Unlike hydrate, the number being sized is an estimate
   * from the previous export rather than the archive in hand, which is why the
   * floor carries the bulk of the budget and this term only extends it.
   */
  repoExportTimeoutPerMiBMs: parseInt(env('METAL_REPO_EXPORT_TIMEOUT_PER_MIB_MS', '400'), 10),

  /**
   * Deadline for a plain guest archive — `/pool/export` (source),
   * `/pool/export-data` (writable state), `/pool/export-home` — where the
   * guest only packs a directory and streams it back.
   *
   * Deliberately its own knob rather than the repo budget or the hydrate one:
   * these share the transfer cost but none of the git work, so a repo export
   * growing must not silently move them, and vice versa. They survived the
   * shared 60 s only because the largest one measured (766 MB) fits, which is
   * a property of today's projects, not of the deadline. Writable state is
   * capped at `DATA_MAX_BYTES` (4 GiB); 10 minutes covers that at
   * 6.8 MB/s, ~19x the rate the measured archive achieved.
   */
  exportTimeoutMs: parseInt(env('METAL_EXPORT_TIMEOUT_MS', '600000'), 10),

  /**
   * How long an open waits for the durable git history before it serves the
   * source's own `.git` and finishes the download in the background. The
   * history download is the long pole of a cold open: on 2026-10-25 one
   * stalled for 128s and held a user on "starting" for 2.5 minutes, though
   * source, data and home were all in place 25s in. A guest that cannot
   * refuse a late adopt (no `ifIdle` in its probe) is always waited for.
   * 0 waits for the download as before.
   */
  repoForegroundMs: parseInt(env('METAL_REPO_HYDRATE_FOREGROUND_MS', '10000'), 10),

  /**
   * Balloon-reclaim before snapshot. Firecracker's CreateSnapshot writes the
   * whole guest RAM region; freed-but-stale pages don't gzip, so a mostly-idle
   * 4 GiB guest still yields a ~400 MiB mem.gz. Inflating the balloon just
   * before the snapshot makes FC `madvise(MADV_DONTNEED)` the reclaimed pages
   * (they snapshot as zeros and compress away). Measured on staging: mem.gz
   * 408 → 134 MiB (~3x) with a healthy restore. The guest comes back with the
   * balloon still inflated, so restoreVM() deflates it to hand RAM back.
   *
   * Reclaim is stats-guided: we read the balloon's available/free estimate and
   * target leaving `balloonFloorMiB` headroom, so we reclaim what's actually
   * free (fast) instead of forcing cache eviction / the driver's "out of puff"
   * retry spin. Requires balloon statistics, which must be enabled pre-boot
   * (see fc-api.machineConfig) — they cannot be turned on after InstanceStart.
   */
  balloonReclaim: env('METAL_SNAP_BALLOON', '1') !== '0',
  /** Guest headroom (MiB) to leave un-reclaimed during pre-snapshot inflate. */
  balloonFloorMiB: parseInt(env('METAL_SNAP_BALLOON_FLOOR_MB', '256'), 10),
  /**
   * Cap on how long to wait for inflation to settle before snapshotting. The
   * driver reclaims GiBs over several seconds; the stats-guided poll breaks
   * early on convergence/plateau, so this is an upper bound — reached only when
   * the guest really is still handing pages over at the deadline. Suspend is a
   * background op, so this latency isn't user-facing. Reclaim reads no stats for
   * nothing: a guest without balloon statistics is skipped, never blind-inflated
   * (there is no way to ask it for the RAM back safely later).
   */
  balloonMaxWaitMs: parseInt(env('METAL_SNAP_BALLOON_MAX_WAIT_MS', '10000'), 10),
  /** Poll interval while waiting for the balloon `actual` size to converge. */
  balloonPollMs: parseInt(env('METAL_SNAP_BALLOON_POLL_MS', '250'), 10),

  /**
   * Idle-VM reclaim. Prod VMs are 4 GiB guests on hosts where RAM, not CPU, is
   * what limits density, and a VM that is loaded but idle keeps its whole
   * footprint (96% of VM-hours are idle; the balloon was only ever inflated
   * right before a snapshot). With this on, the reaper inflates the balloon on
   * a VM that nobody is using — leaving `idleReclaimFloorMiB` of headroom — so
   * the idle tail costs a fraction of its RAM. Activity deflates it again.
   *
   * Off by default: the fleet only turns it on after the staging A/B/C numbers
   * in docs/runbooks/metal-idle-memory.md. Requires balloon stats, which VMs
   * booted before stats existed do not have — those are skipped, never
   * blind-inflated.
   */
  idleReclaim: env('METAL_IDLE_RECLAIM', '0') !== '0',
  /**
   * How long an assigned VM must be idle before its RAM is reclaimed. Must stay
   * shorter than the idle-suspend window, or reclaim would only ever run on a
   * VM that is about to be snapshotted anyway. Also the hysteresis: a VM that
   * was just deflated (by a request) is not reclaimed again until another full
   * window passes, so a polled-every-few-seconds VM cannot flap.
   */
  idleReclaimMs: parseInt(env('METAL_IDLE_RECLAIM_MS', '300000'), 10),
  /** Guest headroom (MiB) left un-reclaimed while the VM is only idle. */
  idleReclaimFloorMiB: parseInt(
    env('METAL_IDLE_RECLAIM_FLOOR_MB', env('METAL_SNAP_BALLOON_FLOOR_MB', '256')),
    10,
  ),

  /**
   * Free page reporting on the balloon. With it on, the guest reports freed
   * pages as it frees them and Firecracker drops them from the host, so an
   * ACTIVE VM gets smaller too — reclaim only helps the idle tail. Pre-boot
   * only (FC's BalloonUpdate takes `amount_mib` alone). Needs
   * CONFIG_PAGE_REPORTING in the guest kernel; the FC CI 6.1.102 kernel we run
   * has it (`docs/runbooks/metal-idle-memory.md`). Off by default: it changes
   * what a snapshot's mem image contains, so it is turned on per host after the
   * staging snap/restore check.
   */
  balloonFreePageReporting: env('METAL_BALLOON_FREE_PAGE_REPORTING', '0') !== '0',

  /**
   * Durable snapshot store. Local NVMe always holds the hot snapshot for
   * sub-second same-host resume; the store adds durability + cross-host
   * mobility (survives node-agent restart / lets another host wake a project).
   *   none → local-only (default; the Phase 2 behavior)
   *   fs   → copy artifacts to `snapStoreDir` (a separate/durable mount; also
   *          used by the lifecycle e2e to simulate off-host durability)
   *   s3   → OCI Object Storage (S3-compat) via Bun's built-in S3 client
   */
  snapStore: env('METAL_SNAP_STORE', 'none') as 'none' | 'fs' | 's3',
  snapStoreDir: env('METAL_SNAP_STORE_DIR', `${WORK}/durable-snapshots`),
  /** Key layout mirrors packages/shared-runtime/src/s3-sync.ts: `{prefix}{projectId}/...`. */
  snapStorePrefix: env('METAL_SNAP_PREFIX', 'metal-snapshots/'),
  snapStoreBucket: env('METAL_SNAP_BUCKET', env('S3_BUCKET', '')),
  s3Endpoint: env('S3_ENDPOINT', ''),
  s3Region: env('S3_REGION', 'us-east-1'),

  /**
   * Writable-state bucket for SERVER-BACKED published apps (the metal analog of
   * the Knative runtime's PublishedDataSync target). Holds `{subdomain}/data.tar.gz`
   * — the SQLite DB + upload dirs a published microVM accumulates. The metal-agent
   * (trusted, holds S3 creds) hydrates it into a published guest on cold boot and
   * exports it back periodically / on suspend, so the guest never needs S3 creds
   * (same trust model as the source workspace archive). Unset → published
   * writable-state durability is disabled (a fresh DB on every cold boot).
   */
  publishDataBucket: env('PUBLISH_DATA_BUCKET', env('S3_PUBLISHED_DATA_BUCKET', '')),
  /** How often to export a live published VM's writable state to S3 (0 = only on suspend). */
  publishDataExportIntervalMs: parseInt(env('METAL_PUBLISH_DATA_EXPORT_INTERVAL_MS', '120000'), 10),

  /**
   * How often to export EVERY live VM's writable state (SQLite DB + uploads) to
   * `{projectId}/project-data.tar.gz` (0 = only on suspend).
   *
   * Suspend-time export alone leaves a hole: a host that panics or is
   * power-cycled never suspends, and an always-on project may run for days
   * between suspends. Unchanged databases are skipped by content hash, so the
   * steady-state cost for idle projects is one export request per cycle.
   */
  projectDataExportIntervalMs: parseInt(
    env('METAL_PROJECT_DATA_EXPORT_INTERVAL_MS', '120000'),
    10,
  ),

  /**
   * Large-database cadence limit. Every replaced `project-data.tar.gz` is kept
   * as a noncurrent version for a day, so a big database that changes every
   * cycle would store hundreds of full copies. Above this archive size,
   * periodic uploads happen at most every `projectDataLargeMinIntervalMs`.
   * Final (suspend) and pre-recycle uploads are never limited.
   */
  projectDataLargeBytes: parseInt(env('METAL_PROJECT_DATA_LARGE_BYTES', String(100 * 1024 * 1024)), 10),
  projectDataLargeMinIntervalMs: parseInt(env('METAL_PROJECT_DATA_LARGE_MIN_INTERVAL_MS', '900000'), 10),

  /**
   * How stale a runtime's durable writable-state archive may be before a
   * recycle REFUSES to replace the runtime (SHO-710).
   *
   * Rotation is the only way a VM reaches new guest code, and the cold boot
   * that follows a recycle hydrates whatever the durable archive holds. If the
   * archive is older than the retention window it is no longer a backup of the
   * data — restoring it is a data loss event with a successful exit code, which
   * is exactly what a `force` recycle would have done to Samsara. Refusing and
   * escalating is the only option that cannot lose writes.
   */
  dataArchiveMaxStaleMs: parseInt(env('METAL_DATA_ARCHIVE_MAX_STALE_MS', String(7 * 24 * 60 * 60 * 1000)), 10),
  /**
   * Host-side writable-state capture from a VM's own disks (SHO-710).
   *
   * The only recovery path that reaches a guest whose exporter is broken — and
   * the only way a VM on pre-#2204 guest code can ever rotate onto a fixed
   * rootfs. `enabled: false` leaves the periodic sweep off (the recycle and
   * rescue paths still use it: they are the deadlock breaker).
   */
  hostDataCaptureEnabled: env('METAL_HOST_DATA_CAPTURE', '1') !== '0',
  /** An export failing for at least this long makes a VM eligible for a host capture. */
  hostDataCaptureAfterMs: parseInt(env('METAL_HOST_DATA_CAPTURE_AFTER_MS', String(60 * 60 * 1000)), 10),
  /** Never capture the same VM more often than this, per successful capture. */
  hostDataCaptureMinIntervalMs: parseInt(env('METAL_HOST_DATA_CAPTURE_MIN_INTERVAL_MS', String(6 * 60 * 60 * 1000)), 10),
  /** Retry delay after a FAILED capture, so a wedged disk is not re-cloned every pass. */
  hostDataCaptureRetryMs: parseInt(env('METAL_HOST_DATA_CAPTURE_RETRY_MS', String(30 * 60 * 1000)), 10),
  /**
   * Hard cap on the quiesce window (guest freeze / Firecracker pause) around the
   * reflink clone. Everything in that window is guest downtime, so it is
   * seconds, not minutes — and a clone that cannot finish inside it is skipped
   * rather than extended.
   */
  hostDataCaptureQuiesceMs: parseInt(env('METAL_HOST_DATA_CAPTURE_QUIESCE_MS', '5000'), 10),
  /**
   * Hard cap on the whole capture, not only the frozen window.
   *
   * Ten minutes is generous for a few-GB `VACUUM INTO` and a tar, and small
   * enough that a pathological database cannot hold a recycle open or leave a
   * capture scratch directory growing forever. Hitting it reports
   * `capture_timeout` and writes nothing further.
   */
  hostDataCaptureTimeoutMs: parseInt(env('METAL_HOST_DATA_CAPTURE_TIMEOUT_MS', String(10 * 60 * 1000)), 10),
  /** `sqlite3` binary used for the `.recover` rebuild of a damaged database. */
  sqlite3Path: env('METAL_SQLITE3_PATH', 'sqlite3'),
  /**
   * How long one durable artifact (database, member database, `.git`, home) may
   * go without a successful save before it counts as UNCOVERED (SHO-710).
   *
   * One hour is the window #2470 measured for this fleet: a 15-minute window
   * resolved and re-fired on a metronomic 30-minute cycle (17 episodes in 8 h,
   * ~300 notifications/day) because the stale-rootfs rotation sweep bursts on
   * :20 and :50, while a 1 h window flapped 0.7% of evaluations. Transient 60 s
   * export timeouts recover well inside it, so they never raise the signal.
   */
  backupUncoveredAfterMs: parseInt(env('METAL_BACKUP_UNCOVERED_AFTER_MS', String(60 * 60 * 1000)), 10),
  /**
   * How often an uncovered kind re-ticks `metal_backup_uncovered_total`.
   *
   * The alert reads `increase(...[15m]) > 0`, so the tick has to be comfortably
   * shorter than that window and longer than a rotation sweep: 10 minutes fires
   * within one window of the threshold crossing and stops within one window of
   * the backup landing.
   */
  backupUncoveredTickMs: parseInt(env('METAL_BACKUP_UNCOVERED_TICK_MS', String(10 * 60 * 1000)), 10),

  /**
   * Parallel ranged GET for large durable artifacts (the ~400 MiB compressed
   * mem image dominates an S3 hydration). A single stream to OCI's S3-compat
   * endpoint caps at ~27 MB/s (~15s for the mem); splitting the object into
   * `s3GetPartBytes` chunks fetched `s3GetConcurrency`-wide saturates the link.
   * Objects at/under one part are fetched in a single request. Set concurrency
   * to 1 (or part to 0) to disable and fall back to the single-stream GET.
   */
  s3GetPartBytes: parseInt(env('METAL_S3_GET_PART_MB', '16'), 10) * 1024 * 1024,
  s3GetConcurrency: parseInt(env('METAL_S3_GET_CONCURRENCY', '8'), 10),

  /**
   * Ceiling on ONE guest export body (SHO-593).
   *
   * Exports are spooled to disk rather than buffered, so this is not a memory
   * bound — it is the runaway guard. The number is the writable-state store's
   * own 4 GiB limit, so a writable-state or home export is never rejected for a
   * size the store would have taken; source exports use `exportSourceMaxBytes`,
   * because they go to workspace storage instead and are legitimately larger.
   * A body past either ceiling is cut off mid-transfer and counted in
   * `metal_export_too_large_total`; what was written is discarded and the
   * durable backup is left as it was.
   */
  exportMaxBytes: parseInt(env('METAL_EXPORT_MAX_MIB', '4096'), 10) * 1024 * 1024,
  /**
   * Runaway ceiling for a workspace SOURCE export — a different number from
   * `exportMaxBytes` on purpose.
   *
   * 4 GiB is the writable-state store's own limit, which is why `exportMaxBytes`
   * is that: a larger writable-state archive would be refused by the store
   * anyway. A source archive never goes there — it lands in workspace storage,
   * which has no such limit — and the largest real workspace source export on
   * staging measures 4.33 GiB. Sharing the 4 GiB number therefore refused the
   * biggest workspace's backup on every single suspend, which is worse than the
   * memory bug it replaced.
   *
   * Still a ceiling (16 GiB) because the spool writes to disk, and an unbounded
   * stream from a broken guest would fill it. Past this the transfer is cut off
   * and counted in `metal_export_too_large_total`.
   */
  exportSourceMaxBytes: parseInt(env('METAL_SOURCE_EXPORT_MAX_MIB', '16384'), 10) * 1024 * 1024,

  /**
   * The same trick applied to cold-boot hydrate, with the host fetching on the
   * guest's behalf (see `hydrate-proxy`).
   *
   * Worth doing because the store's slow mode is per-connection, not per-host:
   * on one 217 MB archive from a production host, a single stream measured
   * 91 MB/s and then 4.0 MB/s minutes later, while eight-wide across the slow
   * patch still held 49.6 MB/s. Guests, which pull single-stream, measured
   * 1.5-10.6 MB/s — against a ~100 s budget before the edge gives up.
   *
   * `maxConcurrent` bounds the host's exposure: each transfer holds at most
   * `partBytes * s3GetConcurrency` in flight, and `hydrateProxyMaxInFlightBytes`
   * is the ceiling on the product across every transfer — `maxConcurrent` is
   * clamped down to fit it, so raising the shared `s3GetConcurrency` cannot
   * quietly raise the hydrate ceiling with it. Exposure does NOT grow with
   * archive size: a part is only fetched as a slot frees, so a GiB-scale archive
   * costs the same memory as a 100 MB one. Past the limit, hydrates take the
   * presigned URL as they do today rather than queue. Set to 0 to turn the proxy
   * off entirely.
   */
  hydrateProxyPartBytes: parseInt(env('METAL_HYDRATE_PROXY_PART_MB', '8'), 10) * 1024 * 1024,
  hydrateProxyMaxConcurrent: parseInt(env('METAL_HYDRATE_PROXY_MAX', '12'), 10),
  /** Hard ceiling, in bytes, on hydrate bytes in flight across all transfers. */
  hydrateProxyMaxInFlightBytes: parseInt(env('METAL_HYDRATE_PROXY_MAX_MIB', '256'), 10) * 1024 * 1024,

  /**
   * Slim durable snapshots. The naive push is ~10 GB/project (full rootfs +
   * uncompressed guest RAM); at 10k projects that is ~100 TB in S3 and a
   * multi-GB download per cache miss. Slim mode shrinks that to ~1-2 GB:
   *   - mem is gzip-streamed to the store and decompressed on pull;
   *   - in dm rootfs mode the small CoW *diff* is pushed instead of the whole
   *     image, and the read-only golden base is uploaded once per rootfs
   *     identity (content-addressed under `basePrefix`) and reused by every
   *     project on that base.
   * Off by default (full artifacts). Requires host validation before prod.
   */
  snapSlim: env('METAL_SNAP_SLIM', '0') !== '0',
  /** Content-addressed prefix for the shared golden base(s) in the store. */
  snapBasePrefix: env('METAL_SNAP_BASE_PREFIX', 'metal-bases/'),
  /** Local cache dir for golden bases pulled from the store (diff-mode restore). */
  baseCacheDir: env('METAL_BASE_CACHE_DIR', `${WORK}/base-cache`),

  /**
   * Rootfs identity stamped into snapshot metadata. A restore is only valid
   * against a byte-compatible rootfs, so if the host's golden rootfs changed
   * (new runtime image / deps) the durable snapshot is stale and we cold-boot
   * instead. Empty → derived cheaply from baseRootfs size+mtime at startup.
   */
  rootfsIdentity: env('METAL_ROOTFS_IDENTITY', ''),

  // --- Phase 5: NVMe garbage collection / cache -----------------------------

  /**
   * Treat local NVMe as a bounded LRU cache of suspended snapshots, backed by
   * the durable store. A background sweep reclaims disk when it crosses the
   * high-water mark, evicting the least-recently-used *durably-backed* suspended
   * projects down to the low-water mark. Evicted projects still resume — they
   * pull from the durable store (a cache miss), so eviction is safe iff a
   * durable copy exists. Requires METAL_SNAP_STORE=fs|s3 to evict live
   * snapshots; with store=none the sweep only reclaims orphans.
   */
  gcIntervalMs: parseInt(env('METAL_GC_INTERVAL_MS', '30000'), 10),
  /** Start evicting when NVMe (METAL_WORK filesystem) crosses this used %. */
  diskHighPct: parseInt(env('METAL_DISK_HIGH_PCT', '85'), 10),
  /** Evict down to this used %. Must be < diskHighPct. */
  diskLowPct: parseInt(env('METAL_DISK_LOW_PCT', '70'), 10),
  /**
   * Reclaim at this used%, BEFORE the alert line, so a slow-filling volume does
   * not live just under a page: `MetalHostDiskPressure` fires at 85%, and a host
   * flat at 84.27% reclaimed nothing at all (staging dal-1, 2026-11-28). A
   * headroom reclaim is a trim — it evicts LRU snapshots only until used% is
   * back under this value, not down to `diskLowPct`.
   *
   * 0 disables it (behaviour before this existed). Ignored unless it sits
   * between `diskLowPct` and `diskHighPct`, so a typo can never page a host by
   * evicting everything every 30s.
   */
  gcHeadroomPct: parseInt(env('METAL_GC_HEADROOM_PCT', '80'), 10),
  /**
   * Most bytes one headroom sweep may reclaim (default 5 GiB, 0 = no limit).
   *
   * The headroom target is often unreachable from the cache: dal-1's NVMe volume
   * is large enough that 4 points of used% is terabytes, while its whole snapshot
   * cache is a few hundred GB. Without a budget, "evict until used < headroom"
   * would empty the warm pool on the first sweep and on every sweep after it.
   * Below the alert line the GC trims, oldest first, and stops; the watermark
   * path above the line stays unbounded because that is where it must be.
   */
  gcHeadroomBudgetBytes: parseInt(env('METAL_GC_HEADROOM_BUDGET_BYTES', String(5 * 1024 ** 3)), 10),
  /**
   * Allow the GC to evict a suspended snapshot on a host with NO durable
   * snapshot store (`METAL_SNAP_STORE=none`), which is every host that has not
   * been given a store.
   *
   * Without a store the local snapshot is the only *snapshot*, so evicting it
   * costs one cold boot from the project's durable git/S3 backups — which is
   * what already happens when the disk fills, only at a moment we choose and
   * before the alert. It is safe because `suspend()` refuses to stop a VM
   * whose current HEAD is not in the durable repo (SHO-442): a snapshot exists
   * only for a project whose source was pushed durably first. A snapshot whose
   * *final* backup did not complete is excluded, since then it may hold the
   * only copy of the last few seconds of work.
   *
   * Off by default: an operator opts a class of host into it deliberately.
   */
  gcEvictWithoutStore: env('METAL_GC_EVICT_WITHOUT_STORE', '') === '1',
  /**
   * Optional absolute cap on the local snapshot cache (bytes). 0 = disabled
   * (watermarks only). When set, the sweep also evicts to keep cache bytes
   * under this ceiling regardless of overall disk %.
   */
  cacheMaxBytes: parseInt(env('METAL_CACHE_MAX_BYTES', '0'), 10),
  /**
   * Durable tiering: projects touched within this window keep a full live-RAM
   * snapshot in the durable store (fast wake). When a project OUTSIDE the window
   * is evicted locally, its durable snapshot is dropped too, so it falls back to
   * the git/S3 workspace cold boot on next open (keeps the durable tier small).
   * Default ~14 days.
   */
  durableActiveWindowMs: parseInt(env('METAL_DURABLE_ACTIVE_WINDOW_MS', String(14 * 24 * 60 * 60 * 1000)), 10),

  /**
   * Per-VM rootfs provisioning off the read-only golden image:
   *   full    → full copyFileSync (safe everywhere; ~8 GiB per VM)
   *   reflink → copy-on-write clone via COPYFILE_FICLONE (XFS reflink / Btrfs);
   *             only diverged blocks consume disk. Falls back to a full copy
   *             (with a warning) on a filesystem without reflink support.
   *   dm      → host-side device-mapper snapshot: one shared RO base + a small
   *             per-VM CoW store exposed as a single block device. Densest and
   *             the only mode whose diff is separable for slim durable pushes,
   *             but requires dmsetup/losetup on the host (see host-bootstrap.sh).
   */
  rootfsCow: env('METAL_ROOTFS_COW', 'reflink') as 'full' | 'reflink' | 'dm',
  /** dm mode: directory for per-VM CoW store files (sparse). */
  dmCowDir: env('METAL_DM_COW_DIR', `${WORK}/cow`),
  /**
   * dm mode: per-VM CoW store size, sparse-allocated (e.g. "2G").
   *
   * `auto` (the default) sizes it from the golden image so the snapshot cannot
   * run out of exceptions before the guest's own filesystem runs out of space.
   * That distinction matters: a full filesystem is an `ENOSPC` the guest can
   * report, whereas a full CoW makes the kernel invalidate the snapshot and
   * fail every subsequent write — the root device dies underneath a running
   * VM. This was a fixed 2 GiB, against a 13.4 GiB image, and VMs that wrote
   * past it died. The stores are sparse, so the larger figure costs nothing
   * until it is actually used.
   *
   * An explicit value is treated as a floor, not a cap: undersizing is never
   * safe, so a smaller setting is raised to the derived size. To bound what a
   * VM can consume, bound the filesystem, not the exception store.
   */
  dmCowSize: env('METAL_DM_COW_SIZE', 'auto'),

  /**
   * Poll each assigned guest's /pool/activity on the reap interval to fold real
   * user traffic (which reaches the guest via DNAT, bypassing the node-agent)
   * into lastTouchedAt, so the idle reaper and GC never suspend/evict a project
   * that is actively serving requests. Fails open (treats a project as active on
   * poll failure) so we never evict on missing data.
   */
  activityPoll: env('METAL_ACTIVITY_POLL', '1') !== '0',
  activityTimeoutMs: parseInt(env('METAL_ACTIVITY_TIMEOUT_MS', '1000'), 10),

  // --- Pull-based self-update -----------------------------------------------

  /** Install dir for the agent code (staged/swapped on self-update). */
  agentDir: AGENT_DIR,
  /** Currently-running version (DEPLOYED_SHA / METAL_AGENT_VERSION). */
  agentVersion: readAgentVersion(),
  /**
   * When on, the agent self-updates to the desired version advertised by the
   * control plane in the heartbeat response (register.ts): download → verify
   * sha256 → atomic swap → graceful restart (KillMode=process keeps microVMs;
   * the new instance re-adopts them). Off disables all self-update.
   *
   * The heartbeat `desired` is the SINGLE source of truth. A prior alternative
   * carrier (polling an S3/https manifest, METAL_SELF_UPDATE_MANIFEST) was
   * removed: it split-brained against the DB channel pointer and restart-looped
   * the agent. The env var is now ignored.
   */
  selfUpdate: env('METAL_SELF_UPDATE', '1') !== '0',
  /**
   * Grace period after process start before any self-update is applied. Lets a
   * fresh instance finish adopting live microVMs and stabilize first, and — if a
   * bad version is ever published — guarantees the agent comes up and serves
   * before it would restart again (no boot-time restart storm).
   */
  selfUpdateSettleMs: parseInt(env('METAL_SELF_UPDATE_SETTLE_MS', '20000'), 10),

  // --- Runtime-image GC (root disk) -----------------------------------------

  /**
   * Root-disk used % at which a rootfs rebuild collects old `shogo-runtime`
   * images BEFORE its `docker pull`, and at which the hourly GC runs on its own.
   * The dal-2 case was a host at 100% whose rebuilds could never succeed, so
   * cleanup must not depend on a rebuild succeeding first.
   */
  rootDiskGcPct: parseInt(env('METAL_ROOT_DISK_GC_PCT', '70'), 10),
  /** How often the unattended image sweep runs (it still waits for the disk % above). */
  imageGcIntervalMs: parseInt(env('METAL_IMAGE_GC_INTERVAL_MS', String(60 * 60_000)), 10),

  // --- Rootfs watch window (auto-rollback after an activation) --------------

  /**
   * How long a freshly activated rootfs is on probation. The pool reports every
   * cold boot it starts from the live image and `maybeRollbackRootfs` puts the
   * previous generation back when the window fills with failures — a bad image
   * is live for at most this long instead of until someone notices (staging,
   * 2026-11-23: an hour of failed boots). Must outlast a normal release's boot
   * churn (re-warm, users returning) so ordinary load is not mistaken for a
   * broken image, and stay short enough that the bad image cannot serve a burst.
   */
  rootfsWatchMs: parseInt(env('METAL_ROOTFS_WATCH_MS', String(DEFAULT_WATCH_MS)), 10),
  /** Cold-boot failures in the window before a rollback is considered at all. */
  rootfsRollbackMinFailures: parseInt(env('METAL_ROOTFS_ROLLBACK_MIN_FAILURES', String(DEFAULT_MIN_FAILURES)), 10),
  /**
   * …and the failure RATE they must exceed (`failures / (failures + successes)`).
   * Both are required: a floor alone rolls back a healthy host having a bad
   * minute, a rate alone rolls back on two failures out of three boots.
   */
  rootfsRollbackRate: parseFloat(env('METAL_ROOTFS_ROLLBACK_RATE', String(DEFAULT_ROLLBACK_RATE))),

  /**
   * How long a boot probe holds its VM up after it first answers /health
   * (METAL_ROOTFS_PROBE_HOLD_MS, default 30 s). An image that answers once and
   * then dies is a bad image, and stopping the probe at the first 200 OK scored
   * one of those healthy (SHO-563: the probe passed, then every live boot on the
   * activated image died). Long enough to catch a start-up crash that happens
   * after the server binds, short enough that a probe of a big image stays
   * inside an operator's patience and the activation's own timeout.
   */
  rootfsProbeHoldMs: parseInt(env('METAL_ROOTFS_PROBE_HOLD_MS', '30000'), 10),

  // --- Phase 1 (Tier 2 docker project class): VM classes --------------------
  dockerClass,
} as const

export type MetalConfig = typeof config

export function homeExpand(p: string): string {
  return p.startsWith('~') ? p.replace('~', homedir()) : p
}

/**
 * True iff this host is configured to run VMs of `vmClass`. Standard is
 * always supported. Docker requires an explicit `METAL_DOCKER_ROOTFS` (the
 * layered image built from `packages/agent-runtime/Dockerfile.docker`) — a
 * host with no docker rootfs configured must never advertise or boot the
 * class, however `SHOGO_RUNTIME_CLASS=docker` shows up in an assign env.
 *
 * A dm host keeps the standard class on the shared snapshot base. A docker
 * VM does not join that base: rootfs.ts copies the docker golden image into
 * its own file, so the live pool's dm devices stay on the standard rootfs.
 */
export function isVmClassSupported(cfg: MetalConfig, vmClass: VmClass): boolean {
  if (vmClass === 'standard') return true
  return cfg.dockerClass.baseRootfs.length > 0 && cfg.dockerClass.poolSize >= 0
}

/** Resolve the effective per-class VM configuration for a boot/spawn. */
export function classConfig(cfg: MetalConfig, vmClass: VmClass): VmClassConfig {
  if (vmClass === 'docker') {
    return {
      ...cfg.dockerClass,
      // Never boot off an empty rootfs path even if a caller ignores
      // isVmClassSupported() — fall back to the standard image so a
      // misconfigured host degrades to "acts like a standard VM" rather than
      // handing Firecracker a rootfs path that doesn't exist.
      baseRootfs: cfg.dockerClass.baseRootfs || cfg.baseRootfs,
      kernel: cfg.dockerClass.kernel || cfg.kernel,
    }
  }
  return {
    vmClass: 'standard',
    kernel: cfg.kernel,
    baseRootfs: cfg.baseRootfs,
    vcpus: cfg.vcpus,
    memMiB: cfg.memMiB,
    poolSize: cfg.poolSize,
    dataDriveMiB: 0,
  }
}

export const VM_CLASSES: VmClass[] = ['standard', 'docker']

<!--
SPDX-License-Identifier: AGPL-3.0-or-later
Copyright (C) 2026 Shogo Technologies, Inc.
-->

# Metal fleet — runbook

> **Audience**: engineers operating the bare-metal Firecracker substrate
> (Latitude.sh hosts running `apps/metal-agent`, routed by the API's
> `metal-warm-pool-controller`).
>
> Desired fleet is declared in
> [`apps/api/src/config/metal-fleet.ts`](../../apps/api/src/config/metal-fleet.ts).
> The reconciler ([`metal-fleet-reconciler.ts`](../../apps/api/src/lib/metal-fleet-reconciler.ts))
> diffs it against the live registry each minute.

## Fleet at a glance

- **Baseline** hosts are monthly commitments. The reconciler **never** buys
  these — it only surfaces drift (a desired host that isn't live). Provisioning
  baseline capacity is a human step (see "Provision a baseline host").
- **Burst** hosts are hourly, created/destroyed automatically on load when
  `burst.enabled` is true for the environment.
- **Observability**: `metal.*` router metrics + per-host `metal.host.*` gauges in
  SigNoz; dashboard `terraform/modules/signoz/dashboards/metal-fleet.json`;
  alerts under `terraform/modules/signoz/alerts/metal-*.yaml`.
- **Host logs**: the metal-agent is dependency-free and logs to journald; a
  host-local `otelcol-metal.service` (installed by `host-bootstrap.sh`, gated on
  `OTEL_EXPORTER_OTLP_ENDPOINT`) tails that journal and ships it to SigNoz as
  `service.name=metal-agent` (`service.namespace=metal-fleet`, tagged with
  `metal.host.id`/`metal.region`). This is the bare-metal analogue of the
  in-cluster k8s-infra stdout scraper. Burst hosts get the SigNoz creds from
  cloud-init automatically; for a pre-existing host, populate the two vars in
  `/etc/metal-agent.env` and re-run `host-bootstrap.sh`. Verify with
  `systemctl status otelcol-metal` and `journalctl -u otelcol-metal`.
- **Admin panel**: super-admin → Infrastructure → Metal Fleet (view drift,
  cordon/drain hosts). Each live host row now shows `agent <sha>` / `rootfs
  <sha>` — the node-agent code version (`DEPLOYED_SHA`) and the release the
  guest rootfs was last rebuilt from (`ROOTFS_SHA`), both carried on the
  heartbeat (`register.ts` → `POST /api/internal/metal/register`). These are
  two independent axes (see self-update.ts): a host can self-update its own
  code without rebuilding the guest rootfs, and vice versa. Before this, the
  only way to check either was `ssh root@<host> cat /opt/metal-agent/DEPLOYED_SHA
  /opt/metal-agent/ROOTFS_SHA` one host at a time.
- **Per-host version check**: `curl -H "Authorization: Bearer $TOKEN"
  http://<host>:9900/version` returns `{hostId, agentVersion, rootfsSha}`
  directly from the host, for when you don't want to wait for the next
  heartbeat (up to `METAL_REGISTER_INTERVAL_MS`, default 30s) or the control
  plane is down. Still needs a symbol-level check if you need to confirm a
  *specific* commit landed inside the guest rootfs (a version string only
  proves which release was requested, not that the rebuild succeeded) — see
  `.github/runtime-image-baseline` for that verification method.
- **Density**: how many VMs one host carries before agent turns degrade is
  measured, not guessed — see
  [`metal-density-soak.md`](./metal-density-soak.md) for the stepped + burst
  soak, the CPU and RAM knees, and the `METAL_MAX_VMS_PER_HOST` recommendation.

## Auto-scaling (burst) — how it works

Each tick the reconciler computes per-region utilization — **active** microVMs ÷
(live hosts × `METAL_MAX_VMS_PER_HOST`), see "VM residency" below — and:

- **scale up** when util ≥ `scaleUpUtilPct` and active burst < `maxPerRegion`
  and the region cooldown has elapsed → creates an hourly Latitude host with
  generated cloud-init that self-bootstraps and joins the fleet;
- **scale down** when util ≤ `scaleDownUtilPct` → **cordon** the newest burst
  host (drains as projects idle), then **destroy** it on a later tick once it
  reports 0 assigned. Two-phase so live projects are never killed.

Only reconciler-created burst hosts (tracked in the registry) are ever
destroyed — baseline hosts are untouchable by the actuator.

## VM residency: active, evictable, suspended

An assigned VM is in one of two resident states, and a third state once it is
suspended. The distinction is what keeps the fleet from buying hosts to hold
VMs nobody is using.

| State | What it means | Counts as capacity? |
|---|---|---|
| **active** | Someone is using it: `alwaysOn`, a busy guest (agent turn, live stream, background task), or real user activity inside `METAL_IDLE_SUSPEND_MS` (15m). | **Yes** — this is the only thing that does. |
| **evictable** | Idle ≥ 15m, not busy, not always-on. Still resident, so a resume is instant — but it is free capacity. | No. |
| **suspended** | Snapshot on local NVMe (+ durable store). A resume restores it. | No. |

`active + evictable = assigned` (the resident total). The classifier is
`MetalWarmPool.vmResidency()`; `status()` reports the split as
`liveness.active` / `liveness.evictable`, and the heartbeat carries both.

**What uses active only:** the idle directive's region utilization
(`idleDirectiveFor`), the host guard in `resolveIdleWindow`, placement order
(`loadRatio`), the burst scaler (`regionUtilPct`), and the
`metal.region.active_util_pct` gauge. An agent that predates this reports no
`active` field, and every one of those falls back to `assigned` — i.e. today's
behaviour, never emptier than reality.

**Eviction.** An evictable VM is suspended early only when an `assign()` or
`resume()` on that host actually needs the slot or the RAM:

- The host is **full** when resident count `assigned.size + 1 >
  METAL_MAX_RESIDENT_VMS_PER_HOST` (0 = no count cap, the default — prod hosts
  already hold ~200 resident VMs, so a cap near 80 would mass-evict), or when
  `MemAvailable − vmMemMiB < METAL_EVICT_MEM_RESERVE_MIB` (default 10% of
  MemTotal; 0 disables the memory trigger; off Linux there is no meminfo, so the
  memory check is off).
- While full, the **longest-idle evictable** VM is suspended, never the project
  being assigned, never one already being evicted (an `evicting` set keeps two
  concurrent assigns from picking the same victim), and it is re-checked for
  evictability immediately before the suspend. A suspend that refuses or throws
  moves on to the next candidate. Cap: `METAL_EVICT_MAX_PER_ASSIGN` (default 3).
- If nothing is evictable the assign proceeds exactly as before — an assign is
  never failed because eviction could not free room. It logs and increments
  `metal_evict_none_available_total`.
- The reaper also runs a **headroom pass** after `reapIdle`: it keeps
  `METAL_EVICT_HEADROOM_SLOTS` (default 2) VMs' worth of room free, so most
  assigns never pay for an on-demand eviction (which is a backup + snapshot on
  the incoming open's path). Counted against `METAL_REAP_MAX_PER_PASS`.

**Why it matters for latency.** An evicted VM's next open is a resume, not an
instant hit. The snapshot records why it was taken (`suspendReason: 'idle' |
'evicted'`), the resume result carries it back, and the control plane labels
`metal.wake_total_ms` / `metal.wake_latency_ms` with `suspend_reason`. Compare
p95 for `evicted` against `idle` before lowering any host count.

**Env vars (all on the metal-agent):**

| Var | Default | Meaning |
|---|---|---|
| `METAL_MAX_RESIDENT_VMS_PER_HOST` | `0` | Resident-VM count cap for the eviction trigger. 0 = no count cap. |
| `METAL_EVICT_MEM_RESERVE_MIB` | `0` → 10% of MemTotal | Host RAM kept free; an assign that would leave less evicts first. 0 disables the memory trigger. |
| `METAL_EVICT_MAX_PER_ASSIGN` | `3` | Most VMs one assign/resume may evict. |
| `METAL_EVICT_HEADROOM_SLOTS` | `2` | Slots the reaper keeps free proactively. 0 disables the pass. |
| `METAL_IDLE_SUSPEND_MS` | `900000` (15m) | Also the evictable threshold. `0` disables idle-suspend **and** eviction. |
| `METAL_IDLE_RECLAIM` | `0` | Inflate the balloon on a VM idle for `METAL_IDLE_RECLAIM_MS` (5m) so an idle VM — including an always-on one — costs a fraction of its RAM. Deflated on the next request. Off until the staging numbers land: see [metal-idle-memory.md](metal-idle-memory.md). |
| `METAL_BALLOON_FREE_PAGE_REPORTING` | `0` | Pre-boot balloon flag: the guest reports freed pages continuously so an active VM shrinks too. |

`METAL_KSM` (`0`) is a **host-bootstrap** variable, not an agent one: it
provisions host KSM behind a security decision. See
[metal-idle-memory.md](metal-idle-memory.md).

Billing is unchanged: an evictable VM is still metered as the `idle` class and
charged nothing (`idleBilling: 'none'`), and eviction goes through
`suspendOrRetire()` so `closeMeter` runs.

## Safety gates (why nothing spends money by accident)

Actuation is OFF by default and layered — ALL must hold to make a provider call:

1. `METAL_FLEET_RECONCILER_ENABLED=true` — runs the loop (else fully off).
2. `METAL_FLEET_ACTUATE=true` — else OBSERVE mode: logs the plan it *would*
   run + emits `metal.fleet.*` metrics, no provider calls.
3. `LATITUDESH_AUTH_TOKEN` present — else observe-only regardless of the flag.
4. Redis leader lease — exactly one API replica actuates per tick.

Staging runs ENABLED + OBSERVE (burst disabled anyway). Verify with:

```
kubectl --context oke-staging -n shogo-staging-system logs deploy/api -c api \
  | grep metal-fleet
# [metal-fleet] reconciler starting (OBSERVE, every 60000ms)
# [metal-fleet] region=us util=4% live=1 burst=0
```

## Enabling burst actuation (production)

Prerequisites (once):

1. **Latitude cap** raised to fit baseline + burst (see the procurement email).
2. **Publish the fleet bundle** (scripts + node-agent source; the ~11 GB rootfs
   is built on-box from the OCIR image, not shipped):

   ```
   bash scripts/metal-agent/publish-fleet-artifacts.sh
   # prints: METAL_FLEET_BUNDLE_URL=<pre-authenticated URL>
   ```

3. **Set the provisioning env** on the API (secrets via the sealed-secret /
   env-sync path, non-secrets in the overlay):

   | var | value |
   |-----|-------|
   | `METAL_FLEET_ACTUATE` | `true` (flip LAST) |
   | `LATITUDESH_AUTH_TOKEN` | Latitude API token (secret) |
   | `LATITUDESH_PROJECT_ID` | `proj_LqG158bE40BOg` |
   | `LATITUDESH_SSH_KEY_ID` | `ssh_XDO7NYqJvNPgw` |
   | `METAL_FLEET_BUNDLE_URL` | from step 2 |
   | `METAL_FLEET_RUNTIME_IMAGE` | amd64-resolvable runtime image tag (e.g. `…:production-multiarch-latest`) |
   | `METAL_FLEET_OCIR_CONFIG_B64` | base64 of the OCIR pull `config.json` (secret) |
   | `METAL_FLEET_CONTROL_PLANE_URL` | API URL agents heartbeat to |
   | `METAL_REGISTER_TOKEN` / `SHOGO_INTERNAL_SECRET` | register/assign token (secret) |
   | `METAL_FLEET_FWD_ALLOW_CIDR` | control-plane egress `IP/32` |
   | `METAL_FLEET_S3_*` (opt, `_EU` suffix) | region S3 for **EU data residency** |

   If any required var is missing, `scale_up` throws and **no server is
   created** — safe by construction.

4. Roll the API, confirm `[metal-fleet] reconciler starting (ACTUATE …)`, then
   watch a scale event end-to-end on the dashboard before trusting it under load.

To pause actuation instantly: set `METAL_FLEET_ACTUATE=false` (observe-only) —
existing burst hosts keep serving; none are added/removed.

## Provision a baseline host (manual)

Baseline is a monthly commitment, so it's deliberate:

1. Create the server (Latitude API, `billing=monthly`) — or let a future
   guarded path do it. Record the `serverId` + public IP in `metal-fleet.ts`.
2. It bootstraps via the same cloud-init path (or run
   `scripts/metal-agent/provision-burst-host.sh` after
   `host-bootstrap.sh`) with `METAL_HOST_ID` set to the baseline id.
3. Confirm it registers (admin panel drift clears; `metal.host.up` shows it).

## Control-plane auth (`METAL_AUTH_MODE`)

The agent API on `:9900` is bound to `0.0.0.0` on hosts with public IPs, so
every control route is reachable from the internet. `METAL_AUTH_MODE` decides
what happens to a request that does not present the control-plane bearer:

| Mode | Behaviour |
| --- | --- |
| `observe` (default) | Serve it, but count it. Deploying this changes nothing. |
| `enforce` | `401`. |
| `off` | Do not check. Escape hatch only. |

The token is `METAL_REGISTER_TOKEN` in `/etc/metal-agent.env` — the same value
the agent already uses for its heartbeat, and the same value the API sends as
`SHOGO_INTERNAL_SECRET`.

**Loopback is exempt**, so everything in this runbook that runs on the host
(`curl localhost:9900/...`) keeps working under `enforce`. Calling an agent
across the network needs the header:

```bash
TOKEN=$(ssh root@<host> 'grep ^METAL_REGISTER_TOKEN= /etc/metal-agent.env | cut -d= -f2-')
curl -s -H "Authorization: Bearer $TOKEN" http://<host>:9900/vms
```

`/healthz` is always open (it is the liveness probe), and guest hydrate pulls
carry their own single-use token, so neither is affected.

### Before flipping a host to `enforce`

Check that nothing is still calling without a credential. Non-zero means a
caller would start getting 401s — find it before enforcing, do not enforce and
wait for the pager:

```bash
ssh root@<host> 'curl -s localhost:9900/metrics | grep metal_control_unauthenticated_total'
```

Expect no output at all once every caller is credentialed. The `reason` label
separates the cases: `missing` (no header — most likely a caller we forgot),
`mismatch` (wrong token — a version skew or a stale env file), `unconfigured`
(this host has no token and would refuse everyone).

### Flipping, and rolling back

```bash
ssh root@<host> "sed -i '/^METAL_AUTH_MODE=/d' /etc/metal-agent.env && \
  echo 'METAL_AUTH_MODE=enforce' >> /etc/metal-agent.env && systemctl restart metal-agent"
```

Rollback is the same command with `observe`, and it is the first thing to try
if control-plane calls start failing after a flip. A restart keeps assigned VMs
alive (`KillMode=process`), so this costs no user-visible resumes. Verify:

```bash
ssh root@<host> 'journalctl -u metal-agent -n 5 | grep "control auth"'
curl -s -o /dev/null -w '%{http_code}\n' http://<host>:9900/vms   # 401 once enforcing
```

### Packet filter (`METAL_CTRL_ALLOW_CIDR`)

Underneath the bearer. Set it to the control-plane egress IPs, comma-separated,
and the agent installs a `SHOGO-CTRL` chain on restart. Empty (the default)
means no filter.

```bash
ssh root@<host> "sed -i '/^METAL_CTRL_ALLOW_CIDR=/d' /etc/metal-agent.env && \
  echo 'METAL_CTRL_ALLOW_CIDR=129.80.99.116/32,92.5.64.210/32' >> /etc/metal-agent.env && \
  systemctl restart metal-agent"
ssh root@<host> 'iptables -L SHOGO-CTRL -n -v'
```

List **both** regions on every host: project deletion calls `/destroy` on every
host holding the project, so a US-only rule on a Frankfurt host silently breaks
cleanup. Loopback and the guest TAP supernet are added automatically and are
not configurable — the guest rule is what keeps `/hydrate-stream` working, and
omitting it breaks every cold boot on the host.

Only port 9900 is filtered; SSH is untouched, so a bad allowlist is recoverable.
Rollback is to clear the variable and restart, which removes the chain:

```bash
ssh root@<host> "sed -i 's|^METAL_CTRL_ALLOW_CIDR=.*|METAL_CTRL_ALLOW_CIDR=|' /etc/metal-agent.env && \
  systemctl restart metal-agent"
```

Per-rule packet counts are the fastest way to see what the filter is doing —
a climbing count on the final `DROP` with a legitimate source is the signal
that an allowlist entry is missing:

```bash
ssh root@<host> 'iptables -L SHOGO-CTRL -n -v --line-numbers'
```

### Production rollout (staging is already enforcing + filtered)

Staging (`72.46.85.83`) runs `enforce` with the filter on. Production is still
open: all five production hosts are included in the auth rollout, and the
production API sends no `Authorization` header at all, because `agentHeaders()`
used to read only `METAL_REGISTER_TOKEN` and the pods set only
`SHOGO_INTERNAL_SECRET`. Enforcing before the callers are fixed would 401 one
hundred percent of control traffic, so the order below is not optional.

1. **Agent code to production.** Run the `Metal node-agent release` workflow
   with `environment=production-us`, then `production-eu` (each region has its
   own control plane and channel pointer). Hosts self-update on heartbeat and
   keep their microVMs across the restart. `METAL_AUTH_MODE` defaults to
   `observe`, so this refuses nothing — it only starts counting.

2. **Make the control plane send the token.** The code fix is already on `main`
   and ships with the next release train. To start the soak sooner without one,
   set `METAL_REGISTER_TOKEN` (to the same value as `SHOGO_INTERNAL_SECRET`) on
   the production API pods: the currently deployed code reads that name and
   will credential every control call except `/touch`, which hardcoded its
   headers and needs the code change. Once the release lands the env var is
   redundant and can be dropped.

3. **Soak.** Watch the counter on every host until it reads zero for 24h. It
   must cover the slow callers — a project delete fanning `/destroy` across
   regions, an admin panel listing `/vms`. `/touch` staying non-zero means
   step 2's code fix has not landed yet.

   ```bash
   for h in 152.236.12.71 67.213.118.79 103.219.171.29 109.94.96.189 160.202.131.99; do
     echo "== $h"; ssh root@$h 'curl -s localhost:9900/metrics | grep control_unauthenticated'
   done
   ```

4. **Enforce, one host at a time**, using the flip above. Verify a real project
   open against that host before moving to the next.

5. **Filter, one host at a time.** Both egress IPs on *every* host:

   ```
   METAL_CTRL_ALLOW_CIDR=129.80.99.116/32,92.5.64.210/32
   ```

   Then watch a real cold boot on that host before continuing. This is the one
   thing staging could not prove: its cold boots have been failing since a
   rootfs rebuild left every local snapshot stale, so no guest ever reached
   `/hydrate-stream` there to exercise the guest-subnet rule end-to-end.

## Workspace drive (`METAL_WORKSPACE_DRIVE_MIB`)

The golden rootfs leaves each VM only about 2 GiB free, so a project with a
large `node_modules` used to fill it ("disk is full, 14 GB used of 14 GB").
With `METAL_WORKSPACE_DRIVE_MIB` > 0, each VM also gets a sparse ext4 drive
(`$METAL_WORK/run/<vm>.ws.ext4`, label `shogo-ws`). `fc-init` mounts it at
`/data`, bind-mounts `/data/workspace` onto `/app/workspace`, and overlays
`/app/.bun/cache`, `/app/.npm` and `/app/.cache` onto it, keeping the image's
prewarmed contents as the read-only lower layer (and the host's shared stack
cache as a second one for `.bun/cache` — see "Shared stack cache" below). Suspend
pushes it to the
durable store as `workspace.tar.gz` (sparse tar), a wake from the store
restores it at the same path, and crash rescue reads the workspace off it.

- Needs a rootfs built with the matching `fc-init`. On an older rootfs the
  drive is attached but never mounted, and the workspace stays on the rootfs.
- Changing the size only affects VMs booted afterwards; existing snapshots
  keep the drive they were suspended with.
- Setting it to 0 stops new VMs getting a drive. Snapshots that already have
  one still restore with it.
- Host e2e: `SSH_TARGET=root@<host> bash scripts/metal-agent/run-workspace-drive-e2e.sh`.
  Staging e2e: `e2e/staging/metal-workspace-disk.test.ts`.

## Shared stack cache (`METAL_STACK_CACHE`)

The runtime image used to prewarm `/app/.bun/cache` with the expo-three (986 MB)
and expo-app (484 MB) bun caches, so every VM's rootfs carried ~1.5 GB of a cache
only mobile and 3D projects read. Those two trees now live in **one read-only
ext4 per host** (`$METAL_WORK/img/stack-cache.ext4`, label `shogo-stackcache`).
Every VM of every class gets it as a read-only virtio-blk drive; `fc-init` finds
it by label, mounts it at `/opt/stack-cache`, and adds `/opt/stack-cache/bun` as
a second read-only lowerdir of the `.bun/cache` overlay — with the upper layer on
the workspace drive when there is one, and on the rootfs when there is not. The
image keeps the react runtime-template prewarm, which every pod pre-seeds.

- Built by `STACK_CACHE=1 bash scripts/metal-agent/build-runtime-rootfs.sh` (on
  the host, during the same convergence as the rootfs) from the release's
  `<prefix>-stackcache-multiarch-<sha>` image, pushed by the `stack-cache` job in
  `runtime-multiarch.yml`. `STACK_CACHE_IMAGE` overrides that tag;
  `STACK_CACHE_OUT` the path.
- **Versioned with the rootfs**: activation parks the outgoing cache at
  `.prev` beside the image's, a rollback restores it, and the disk-pressure GC
  collects the spare generations together. A boot probe of
  `rootfs.ext4.staged` uses `stack-cache.ext4.staged`, never the live cache.
- `METAL_STACK_CACHE` overrides the path, and is what the agent reports; when the
  file is absent the drive is simply not attached and expo installs are cold —
  nothing fails.
- The path is resolved when the agent starts, so a host that has just built its
  **first** cache attaches it after the next `systemctl restart metal-agent`.
  Boots before that are cold, not broken.
- The bytes are host-wide and never pushed to the durable store. A snapshot taken
  on a host that had a cache, resumed on a host that does not, **cold-boots** by
  design — the alternative is a failed `LoadSnapshot` on a missing block device.
  It shows up as `metal_resume_cold_miss_total` with the reason logged.
- Check one by hand:

  ```bash
  blkid -L shogo-stackcache                      # /dev/vdX on a running guest
  debugfs -R 'stat /bun' "$METAL_WORK/img/stack-cache.ext4"
  ssh root@<host> 'ls -la /opt/fc-spike/img/stack-cache.ext4*'
  ```

- To rebuild on one host without a rollout:
  `STACK_CACHE=1 STACK_CACHE_IMAGE=<registry>/shogo/shogo-runtime:<prefix>-stackcache-multiarch-<sha> DOCKER_CONFIG=/root/.docker-ocir OUT=/opt/fc-spike/img/runtime.ext4 bash /root/build-runtime-rootfs.sh`
  — it writes `stack-cache.ext4` beside the live image, taking effect on each
  VM's next boot.

## Fault injection for the staging durability e2e (`METAL_E2E_FAULTS`)

`e2e/staging/metal-durability.test.ts` crashes a VM and drops a suspended
snapshot through `POST /e2e/fault` on the owning host (reached via the API's
`/api/internal/e2e/runtime-fault` backdoor). The route is a 404 unless the host
runs with `METAL_E2E_FAULTS=1`. Set it on **staging hosts only**:

```bash
ssh root@<staging-host> "sed -i '/^METAL_E2E_FAULTS=/d' /etc/metal-agent.env && \
  echo 'METAL_E2E_FAULTS=1' >> /etc/metal-agent.env && systemctl restart metal-agent"
```

Without it the suite skips its fault tests rather than failing.

## After a rollout that rebuilds the rootfs

### A staged image without its guest init is never activated

Every rootfs image must carry an executable guest init — `METAL_GUEST_INIT`,
default `/usr/local/bin/fc-init`, the same path `guestBootArgs` passes as
`init=`: the kernel execs it as PID 1, and an image without it does not boot
badly, it does not boot at all — `Kernel panic - not syncing: Requested init /usr/local/bin/fc-init
failed (error -2)` before userspace. On 2026-11-23 staging activated such an
image and lost every cold boot on the host until it was rebuilt by hand.

Four gates now stand between a broken build and the fleet, and a failure at any
of them leaves the live image in service:

1. `build-runtime-rootfs.sh` builds into a private `mktemp -d` (its own
   `rootfs.tar` and mountpoint, `flock` on `$WORKDIR/.build.lock`), and after the
   unmount reads the staged file itself with `debugfs` — not the mountpoint —
   before the rename. `VERIFY_ROOTFS_IMAGE_ONLY=<image> bash
   build-runtime-rootfs.sh` runs just that check against any image file.
2. `buildRootfsImage` refuses to rename a build whose guest init is missing.
3. `maybeActivateRootfs` probes each staged image with `debugfs` before the
   rename — on the control plane's `activateRootfs` and on the self-activate
   path after 3h. On a bad one it logs `REFUSING to activate rootfs …`, leaves
   the staged file for inspection, clears the staged marker so the next heartbeat
   rebuilds, and the host keeps serving its current image.
4. `maybeActivateRootfs` boots real throwaway VMs from the staged image before
   the swap (SHO-552, SHO-563). Gate 3 catches a missing init; this catches an
   init that is present, executable, and still cannot serve a VM. It boots
   `min(2, METAL_POOL_BOOT_CONCURRENCY)` VMs in parallel (the way the post-restart
   fill boots them), provisions the standard image through the same dm snapshot
   live will use, and holds each VM up for `METAL_ROOTFS_PROBE_HOLD_MS`
   (default 30 s) after it first answers `/health` — an image that answers once
   and then dies is a bad image. On failure it logs
   `REFUSING to activate rootfs … boot probe failed: …`, marks the version as
   bad so the next heartbeat does not rebuild the same broken release, and leaves
   the live image untouched.

To check the guest init by hand:

```bash
debugfs -R 'stat /usr/local/bin/fc-init' /opt/fc-spike/img/runtime.ext4
# Inode: … Mode:  0755 …
```

### The previous generation is kept, and bad versions are remembered (SHO-552)

**`.prev` backup.** Before every rename, `activateStagedImages` parks the
outgoing image at `<base>.prev` (e.g. `runtime.ext4.prev`). Exactly one spare
generation is kept per class — a second activation replaces `.prev`. It survives
until either the 15-minute watch closes and disk is reclaimed normally, or a
rollback puts it back.

**Watch window.** For 15 minutes after an activation (`METAL_ROOTFS_WATCH_MS`,
default 15 min) the host watches its cold boots. If ≥ 5 fail and more than half
of all boots fail, the agent rolls back automatically: it renames `runtime.ext4.prev`
back to `runtime.ext4`, restores `ROOTFS_SHA`, logs

```
[self-update] ROLLED BACK rootfs <new> → <prev>: <f>/<n> cold boots failed in <m>m (<top error>) — restarting metal-agent...
```

and restarts. The rolled-back version is added to the bad list so it cannot be
re-applied. Adjust the thresholds with `METAL_ROOTFS_ROLLBACK_MIN_FAILURES` and
`METAL_ROOTFS_ROLLBACK_RATE`.

**Manual rollback.** When the control plane can reach the host (and it still has
a `.prev`), trigger a rollback immediately without waiting for the watch window:

```bash
curl -sX POST http://<host>:9900/admin/rollback-rootfs
# {"ok":true}      ← process restarts; SSH may drop
```

If there is no `.prev` (a host that has not activated anything since the last
restart, or whose spare was dropped for disk space), the response is 409:

```json
{"ok":false,"error":"runtime.ext4.prev is missing — this host has nothing to roll back to"}
```

The file-swap equivalent when the HTTP port is unreachable:

```bash
systemctl stop metal-agent
mv /opt/metal-agent/runtime.ext4.prev /opt/metal-agent/runtime.ext4
# docker class too, if present:
mv /opt/metal-agent/docker-runtime.ext4.prev /opt/metal-agent/docker-runtime.ext4
# restore the version marker:
echo <prev-version> > /opt/metal-agent/ROOTFS_SHA
rm -f /opt/metal-agent/ROOTFS_WATCH /opt/metal-agent/ROOTFS_PREV
systemctl start metal-agent
```

**Bad list.** `ROOTFS_BAD` (`/opt/metal-agent/ROOTFS_BAD`) is a JSON list of
versions and revisions proven not to boot, capped at the last 20. `shouldRebuildRootfs`
and `maybeActivateRootfs` skip anything on it. The heartbeat reports the most
recent entry as `rootfsRejected` on `/api/internal/metal/fleet`, which is how a
host stuck on an older image explains itself. To read it, from any replica or
from a host:

```bash
# Fleet view — the same field the release gate and the promote script can read.
curl -s -H "Authorization: Bearer $METAL_REGISTER_TOKEN" \
  http://api:3000/api/internal/metal/fleet \
  | jq -r '.hosts[] | "\(.hostId)  \(.rootfsRevision // "-")  \(.rootfsRejected // "-")"'
# dal-1  718a651b...  {"version":"v1.2.3","revision":"abc123","reason":"boot probe failed: standard image: VM never became healthy","at":1748000000000}
# dal-2  50be8578...  -

# On the host itself:
cat /opt/metal-agent/ROOTFS_BAD | jq .
# [{"version":"v1.2.3","revision":"abc123","reason":"boot probe failed: standard image: VM never became healthy","at":1748000000000}]
```

To force a retry of a version on the bad list (after a fix is deployed):

```bash
# Remove just that entry:
cat /opt/metal-agent/ROOTFS_BAD | jq 'map(select(.version != "v1.2.3"))' \
  | sudo tee /opt/metal-agent/ROOTFS_BAD
```

### The generation a rollback removed is kept, and can be probed (SHO-563)

A rollback used to destroy the only copy of the image that failed: `.prev` was
renamed over `runtime.ext4` and the bad inode was gone. Staging lost the
`d9b63a52` image that way on 2026-11-24, and the investigation had nothing to
boot. Now the bad image is parked first:

```
/opt/metal-agent/runtime.ext4.failed           # the standard class
/opt/metal-agent/docker-runtime.ext4.failed    # the docker class
/opt/metal-agent/ROOTFS_FAILED                 # what it was and why
/opt/metal-agent/rootfs-failed/*.serial        # first 3 failed cold boots' serials
```

`ROOTFS_FAILED` is JSON — `{version, revision, reason, at, serials[]}` — and is
also reported as `rootfsFailed` by the admin status route:

```bash
curl -s http://<host>:9900/status | jq '.rootfsFailed'
# {"version":"d9b63a5","revision":"d9b63a52","reason":"auto rollback: 8/8 cold boots failed (VM … exited before healthy (signal SIGKILL))","at":…,"serials":[…]}
```

At most one `.failed` exists per class: the next rollback replaces it, and an
activation whose watch closes cleanly deletes it (it is a spare, not a
generation). Under disk pressure it is the **first** thing dropped, before
`.prev` — it is evidence, never a rollback target.

Inspect it without activating it:

```bash
# What is inside (read-only, no mounts)?
debugfs -R 'stat /usr/local/bin/fc-init' /opt/metal-agent/runtime.ext4.failed
debugfs -R 'cat /etc/shogo-runtime-revision' /opt/metal-agent/runtime.ext4.failed

# Boot it for real, in the class it failed in, and watch /health for 30 s.
curl -sX POST http://<host>:9900/admin/probe-rootfs \
  -d '{"image":"failed","vmClass":"standard"}'
# {"ok":false,"error":"stopped answering /health inside the 30000ms hold window (signal SIGKILL 2.1s after spawn)","healthyAfterMs":812,"fcExit":{"code":null,"signal":"SIGKILL"},"serialTail":"…","heldMs":30000,"image":"/opt/metal-agent/runtime.ext4.failed"}
```

`image` is one of `live`, `prev`, `staged`, `failed`; `vmClass` is `standard`
(default) or `docker`; `holdMs` defaults to `METAL_ROOTFS_PROBE_HOLD_MS`. The
route boots real VMs and holds them, so it is slow by design. It never touches
the live image, the pool, or the watch ledger, and it refuses (404) when the
class holds no such image. `422` means the image booted and did not survive —
which is the answer, not a bug.

Delete it when you are done with it (or let the next rollback replace it):

```bash
systemctl stop metal-agent
rm -f /opt/metal-agent/runtime.ext4.failed /opt/metal-agent/ROOTFS_FAILED
rm -rf /opt/metal-agent/rootfs-failed
systemctl start metal-agent
```

**A boot that never answers `/health` says how it died.** `exited before healthy`
carries the firecracker exit code or signal and the guest's last serial line, so
a host kill and a guest crash are distinguishable from the log alone:

```
VM fcvm-5-mwugbkru exited before healthy (signal SIGKILL 2.1s after spawn, last: [fc-init] workspace drive /dev/vdc mounted at /data)
VM fcvm-6-mwugbkru exited before healthy (code 0 3.4s after spawn, last: Kernel panic - not syncing: …)
```

The `ROLLED BACK` line carries the same text as its `<top error>`, and the 20-line
serial tail rides on the error for the caller.

**Stale `*.bak` files.** Hosts that were manually recovered before SHO-552 may
still have `runtime.ext4.bak` or similar files from July 2026. These are not
managed by the agent and are not counted in space budgets. Remove them by hand
when disk pressure appears: `rm /opt/metal-agent/runtime.ext4.bak`. The `.prev`
files from the new mechanism are distinct and are managed automatically.

An image replaced out of band (a manual rebuild over `METAL_ROOTFS`) also needs
the agent's shared base loop re-attached; the agent re-checks the loop's backing
path and does that on the next VM, so no restart is needed.

A release that rebuilds the guest rootfs (`metal-agent-deploy` with
`rebuild_rootfs=true`, or any release that changes the runtime image) makes
every existing snapshot stale. Without help, each user's next open cold-boots
from S3, which takes about 90 seconds. The re-warm job handles this. It boots
every runtime used recently on the new image and suspends it again, so the next
open is a normal warm resume.

It covers both kinds of runtime: project runtimes (`ws:proj:<projectId>`) and
unpinned workspace chat sessions (`ws:<workspaceId>`). It never changes user
code, schema or data. A boot hydrates from the latest backups, and the suspend
takes a fresh snapshot. Nothing is written back.

### It runs automatically

A leader-elected watcher in the API (`metal-rewarm.ts`) checks the fleet every
minute. It starts a job for a region once:

- every live host in the region reports the same new `rootfsSha` on its
  heartbeat;
- that has held for `METAL_REWARM_SETTLE_MS` (2 minutes), because a host stamps
  `ROOTFS_SHA` just before its agent restarts onto the new image; and
- at least `METAL_REWARM_MIN_INTERVAL_MS` (2 hours) has passed since the last
  automatic job in that region.

The first sha the watcher ever sees is only recorded. A fresh deploy does not
start a job. Look for `[metal-rewarm]` lines in the API logs.

### What the job does with each runtime

Candidates are managed projects with runtimes enabled, plus workspace sessions,
active within `METAL_REWARM_SINCE_HOURS` (48), newest first, capped at
`METAL_REWARM_MAX_RUNTIMES`. Only workspaces whose `homeRegion` is this region
are included: the regions share one database, and warming a workspace outside
its home region would boot it on the wrong fleet. For each one:

| State on the host | Outcome |
| --- | --- |
| Running on the new image, or suspended from it | `already-warm` |
| Running on the old image, with an agent stream or activity in the last 10 minutes | `in-use` (left alone) |
| Running on the old image, idle | recycled (backed up, stopped), then booted fresh |
| Suspended on the old image, or not on any host | booted, then suspended |

A job never suspends a runtime that a user opened while it was warming
(`user-opened`), or one with an agent turn in flight (`busy`). It waits while a
host is above its headroom ceiling — RAM in use (`METAL_REWARM_MAX_HOST_UTIL_PCT`,
90%), or, for an agent too old to report memory, its VM count
(`METAL_REWARM_MAX_HOST_VM_UTIL_PCT`, 95%) — or over its disk watermark. The
count ceiling is deliberately not applied to hosts that do report memory: one
big host carries twice the nominal VM cap while most of its RAM is free, and
gating it on the count would bar warms from where most of the wave lands. Other
outcomes to know:

- `warmed-api-not-ready`: suspended, but the project's API server did not come
  up within the readiness window. The next open works, but look at the project.
- `boot-failed`, `recycle-aborted`, `suspend-failed`: the runtime was left as it
  was. The next open cold-boots as it would have anyway.
- `unknown-rootfs`: the host is running an agent too old to report which image a
  VM booted from. It clears once the new agent is deployed.

Outcomes are counted on the `metal.rewarm{outcome}` metric.

### Operating a job by hand

All endpoints need a super-admin session. Every action writes an
`[admin-audit]` log line.

```bash
API=https://studio.shogo.ai/api/admin/metal/rewarm

# See what would be warmed, without touching anything
curl -X POST $API -H 'Content-Type: application/json' --cookie "$SUPER_ADMIN_SESSION" \
  -d '{"dryRun":true,"sinceHours":48}'

# Start a job (all fields optional)
curl -X POST $API -H 'Content-Type: application/json' --cookie "$SUPER_ADMIN_SESSION" \
  -d '{"region":"us","sinceHours":48,"concurrency":2,"reason":"rootfs rebuild for #123"}'

# Progress: state, counts per outcome, the last 50 items, fleet stats before and after
curl $API --cookie "$SUPER_ADMIN_SESSION"

# Pause, resume, cancel
curl -X POST $API/pause --cookie "$SUPER_ADMIN_SESSION"
curl -X POST $API/resume --cookie "$SUPER_ADMIN_SESSION"
curl -X DELETE $API --cookie "$SUPER_ADMIN_SESSION"
```

`POST` returns `202` when the job starts, and `409` when another job is already
running (only one runs at a time, across all API replicas). `GET` reports
`interrupted` if the API replica running the job died. Start it again; runtimes
already warmed report `already-warm`.

The `POST` body accepts `sinceHours` (1 to 336), `concurrency` per host (1 to
12), `maxRuntimes`, `maxBytes` and `region`. Once the memory snapshots the job
has written add up to `maxBytes`, the remaining runtimes are recorded as
`skipped-bytes`.

### How long it takes

Each runtime takes about 90 seconds. Concurrency is
`METAL_REWARM_CONCURRENCY_PER_HOST` (4) times the number of hosts in the region,
up to 12. So about 400 runtimes on 6 hosts take about 50 minutes, and 100 on a
single host about 40. Users who open
a project during the job get a normal cold boot, and the job skips that project.

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `METAL_REWARM_AUTO` | `true` | Start jobs automatically after a rootfs change |
| `METAL_REWARM_SINCE_HOURS` | `48` | How far back "recently used" goes |
| `METAL_REWARM_CONCURRENCY_PER_HOST` | `4` | Boots in flight per host |
| `METAL_REWARM_MAX_RUNTIMES` | `1000` | Most runtimes one job will warm |
| `METAL_REWARM_MAX_BYTES` | `0` (off) | Stop after this many snapshot bytes |
| `METAL_REWARM_MIN_INTERVAL_MS` | 2 hours | Minimum gap between automatic jobs per region |
| `METAL_REWARM_SETTLE_MS` | 2 minutes | How long the new sha must hold before a job starts |
| `METAL_REWARM_MAX_HOST_UTIL_PCT` | `90` | Wait while a host's RAM in use is above this |
| `METAL_REWARM_MAX_HOST_VM_UTIL_PCT` | `95` | The same ceiling for hosts that report no memory, measured as % of the VM cap |
| `METAL_PLACEMENT_TTL_S` | 7 days | How long the API remembers which host holds a runtime |
| `METAL_STOP_TIMEOUT_MS` | 90 seconds | How long the API waits for a host to suspend a runtime |

The placement TTL matters here. If the API forgets where a suspended runtime
lives, the next open goes to a different host and cold-boots, which wastes the
warming.

## Incident triage

### `MetalFcProcessLeak` — untracked firecracker processes climbing
The churn process-leak (2026-07 staging incident). The kill-on-failure + orphan
reaper should prevent it; if it recurs:

1. On the host: `curl -s localhost:9900/vms | jq '.fcProcs,(.assigned|length),.available'`
   and `pgrep -c firecracker`.
2. Cordon it from the admin panel (drains, keeps serving live projects).
3. Recover: `systemctl restart metal-agent` — systemd kills the whole cgroup,
   clearing every orphan. Cache (suspended snapshots) survives the restart.

### `MetalTapLeak` / `MetalTapExhaustion` — a host's /30 space filling up
Each microVM takes a `/30` out of `172.16.0.0/16`, so a host has 16384 slots and
each is held by an `fctap<n>` device. This is the 2026-07 US-region outage: taps
leaked (removed VMs whose device was never deleted), the allocator ran off the end
of the `/16`, and `deriveNet` produced `172.16.8282.225/30` — `ip addr add`
rejected it, every `/assign` 500'd, and project runtimes hung on "starting up…".

Two mechanisms now stand between a leak and that outage: the allocator wraps and
skips devices present on the host (never returns an out-of-range index), and the
GC sweep reclaims taps that belong to no VM. So this should only ever be a graph
to watch, not an incident. If it climbs anyway:

1. Separate a leak from legitimate growth first, because both end at the same
   cliff. Fleet-wide, `metal.host.taps_in_use` minus
   (`available` + `assigned` + `suspended`) is the leaked count (`MetalTapLeak`),
   while `metal.host.tap_used_pct` is how close the host is to having no blocks
   left at all (`MetalTapExhaustion`). Note that a big local snapshot cache is
   not a leak: suspended VMs keep their tap on purpose, and a DAL host healthily
   carries ~3500 of them. On the host itself,
   `curl -s localhost:9900/metrics | grep metal_tap` plus a rising
   `metal_gc_taps_reclaimed_total` tells you whether the GC is keeping up.
2. Count the devices nothing has open — the sweep's own candidates:
   `ip -o link show | grep -c 'fctap.*NO-CARRIER'`. Devices WITHOUT `NO-CARRIER`
   have a live firecracker attached and are never touched.
3. Reclaim is deliberately slow: two consecutive sweeps must agree, and each takes
   at most 200. A large backlog drains over several `gcIntervalMs` periods.
4. Only if you must reclaim by hand, and only for an index with no live VM:
   `ip link del fctap<n>`. Deleting a device a running guest holds cuts its
   networking (`Failed to write to tap: File descriptor in bad state`) and the
   project must be recycled.

### `MetalHostRootDiskPressure` — ROOT disk > 80% (critical 90%)
The ROOT filesystem, not the NVMe cache: it holds `/var/lib/docker`, where each
rootfs rebuild leaves its `shogo-runtime` image (~5.7 GB). At 100% every
self-update on the host fails with "no space left on device" while the host
keeps serving old guest code (dal-2, Oct 21–31 2026: 83 images, 100%, 14k failed
updates in 24h). The agent collects old images itself (`image-gc.ts`) after a
rebuild, before a pull above `METAL_ROOT_DISK_GC_PCT` (70%), and hourly above
the same threshold. When the alert fires, the collector is not running (an agent
older than that change), the daemon is unreachable, or a failed build left a
multi-GB tar. Triage:

```
ssh root@<host>
docker images --format '{{.Repository}}:{{.Tag}}' | grep -c shogo-runtime   # expect 1-2
journalctl -u metal-agent | grep image-gc                                    # removals + disk % before/after
ls -la /opt/fc-spike/build/                                       # no leftover build.* dirs
```

Cordon the host until it is back under 80%; the fleet keeps serving from its
siblings. `metal.host.root_disk_used_pct` on the fleet dashboard is the graph.

### `MetalHostDiskPressure` — NVMe > 85%
GC evicting to S3 can't keep up. Cordon the hot host so it stops taking new cold
placements; burst/siblings absorb; disk recovers as idle projects evict. If
fleet-wide, add baseline capacity or raise `maxPerRegion`.

### `MetalWakeLatencyHigh` — wake p95 > 15s
Check `metal.host.disk_used_pct` (local cache cold → S3 pulls), the assignment
`source` mix, and `metal.cold_miss` (a burst of brand-new projects legitimately
inflates p95). Cordon a saturated host.

### `MetalNoHostFallback` — no live host for metal projects
Fleet (partly) down. Check admin panel live-vs-desired; agent `register`
warnings; that not every host is cordoned; `systemctl status metal-agent` on the
hosts.

### A user's runtime is stuck (API 502/503, `EADDRINUSE` on 3101)
Symptom: the project's API returns 502/503 and the runtime log shows the API
server crash-looping on `EADDRINUSE`. The usual cause is a process that was
wedged when the VM was suspended: stop means suspend-to-snapshot, so every
resume brings the wedged process back and it keeps holding the port. Stopping
or reopening the project does not help. Guests with `/pool/quiesce` stop their
API servers before each snapshot, which prevents most new cases.

Do not use `DELETE /api/admin/pods/:projectId`. That is project-deletion
teardown and does nothing for a metal runtime. Recycle instead. It backs up
source, git, database and uploads from the live guest (resuming it first if only
a snapshot exists), then stops it without a snapshot, so the next open
cold-boots from the backups. Nothing in the user's code, schema or data changes.

```bash
curl -X POST https://studio.shogo.ai/api/admin/runtimes/recycle \
  -H 'Content-Type: application/json' --cookie "$SUPER_ADMIN_SESSION" \
  -d '{"projectId":"<projectId>","reason":"EADDRINUSE loop, ticket #123"}'
```

- `200`: recycled. `coldBoot.apiReady` says whether the API came back within
  two minutes. `results[].report.steps` lists every backup step.
- `409`: aborted, and nothing was removed. A step failed (S3 error, a
  quarantined backup, an untrusted database, an agent turn in flight). The
  report names the step. Fix the cause and retry. Only pass `"force": true` once
  you have accepted losing whatever that step failed to save.
- `404`: no host holds the runtime. It already cold-boots on next open.

`workspaceId` targets a workspace-session runtime (`ws:<workspaceId>`) instead.
Every call is logged as an `[admin-audit]` line with the actor, reason and step
report.

On a single host, the equivalent is `POST localhost:9900/recycle` with
`{"projectId":"ws:proj:<id>","env":{...}}` and the control-plane bearer. Without
the open `env`, a suspended workspace runtime cannot learn its members and the
recycle aborts.

#### API health watchdog (`METAL_API_WATCHDOG`)
Each host also recycles on its own. Guests report every project's API server
phase in `/pool/activity`. A runtime whose API server stays unhealthy (crashed,
or stuck starting/restarting) for `METAL_API_UNHEALTHY_RECYCLE_MS` (default 10
minutes), with no agent turn in flight, is recycled exactly as above, at most
once an hour and twice a day per runtime. It runs in the idle-suspend scan, so
it is inactive on a host with `METAL_IDLE_SUSPEND_MS=0`.

- `observe` (default): logs `watchdog (observe): would recycle …` and counts
  `metal_auto_recycle_observed_total`. Nothing is recycled.
- `enforce`: recycles. Watch `metal_auto_recycle_ok_total`,
  `metal_auto_recycle_aborted_total` (a backup failed, nothing removed) and
  `metal_auto_recycle_rate_limited_total`.
- `off`: disabled.

`metal_api_unhealthy` is the number of live runtimes currently unhealthy, and
`/vms` shows `apiUnhealthyMs` and `apiUnhealthyProjects` per VM. Run `observe`
for a while and check that what it would have recycled matches real incidents
before switching a host to `enforce`. A project that is broken in its own code
stays unhealthy after a recycle, and the rate limit is what stops a loop.

### Restoring a project's database from an earlier point
Writable state (SQLite database + uploads) lives at
`{projectId}/project-data.tar.gz` in `shogo-workspaces-<env>`, uploaded every 2
minutes while it changes. Large databases (over
`METAL_PROJECT_DATA_LARGE_BYTES`, default 100 MB) upload at most every
`METAL_PROJECT_DATA_LARGE_MIN_INTERVAL_MS` (15 minutes); suspend and recycle
always upload. Recovery points:

- Last 24 hours: previous object versions of `project-data.tar.gz` (a
  lifecycle rule reaps them after a day).
  `oci os object list-object-versions -bn shogo-workspaces-production --prefix <projectId>/project-data.tar.gz`
- Last 30 days: `{projectId}/project-data/daily/<YYYY-MM-DD>.tar.gz`, each the
  state at the end of that UTC day.

To restore, stop the project first (its final backup lands), then copy the
chosen version over `project-data.tar.gz`. The copy gives the archive a new
ETag, so the suspended snapshot counts as behind storage and the next open
cold-boots and hydrates the restored archive instead of resuming.

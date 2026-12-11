<!--
SPDX-License-Identifier: AGPL-3.0-or-later
Copyright (C) 2026 Shogo Technologies, Inc.
-->

# Metal: recovering a runtime whose writable-state backup stopped (SHO-710)

> **Audience**: whoever is holding the page for `MetalDataBackupUncovered`, or
> picking up the four workspaces from [SHO-710](#the-four-workspaces).
>
> **Nothing in this runbook deletes data.** Every step that could (dropping a
> `raw/` or `recovered/` key, accepting a stale archive on a recycle, recycling
> the live Samsara VM) waits for Russell's explicit OK in the card thread.

## What this covers

A runtime's **writable state** — `prisma/dev.db` plus `uploads/` and friends —
is backed up to `{projectId}/project-data.tar.gz` in `shogo-workspaces-<env>`,
every `METAL_PROJECT_DATA_EXPORT_INTERVAL_MS` (default 2 min) and again on
suspend/recycle. Between 4 and 11 December 2026 five workspaces had **no
successful backup for a full 7-day retention window**, and the only trace was
one journal line per export cycle:

```
[pool] writable-state backup failed for workspace member 6f15d23f-…:
  /pool/export-data failed (500): database disk image is malformed
```

The root cause was a deadlock, not (mostly) corruption: those guests ran code
from before SHO-541/#2204. Their `snapshotSqlite` could not produce a snapshot
even where the database was healthy, and rotation — the only way to reach fixed
guest code — needs a final data backup first. Because those guests also predate
the named failure code, they answered a **plain 500 whose body is the SQLite
message**, so the host recorded nothing on the VM: no `dataSnapshotFailure`, no
gauge, no 6 h backoff, and nothing for an alert to read.

Two things changed (SHO-710):

1. **The host can take the backup itself.** `pool.captureDataFromDisks()` freezes
   (or pauses) the guest, reflink-clones its workspace drive, thaws, mounts the
   clone and runs `VACUUM INTO` on the copy. It runs periodically for a VM whose
   exports have been failing for over an hour, during a recycle, and when a dead
   VM is rescued from disk. That breaks the deadlock: a VM can now reach fixed
   guest code without first having working guest code.
2. **Every failure reason counts, and coverage is measured per artifact.**
   `metal_data_backup_failed_total{reason}` and
   `metal_data_backup_failing_vms{reason}` classify every export failure, and
   `metal_backup_uncovered_total{kind,reason}` is the alert's signal: it ticks
   while a durable artifact (`data`, `member_data`, `repo` or `home`) has had no
   successful save for `METAL_BACKUP_UNCOVERED_AFTER_MS` (default 1 h), once per
   `METAL_BACKUP_UNCOVERED_TICK_MS` (default 10 min). `lastCoveredAt` advances
   on a 304/204 too, so an idle project does not page.

   Why per kind: a runtime can be half-backed-up. `92caf1cd` was writing its
   database every cycle while its home and its `.git` had not been written for
   a week, and a data-only signal called that healthy.

   Which kinds a given runtime is ASKED about, because asking the wrong one is a
   false alarm rather than a missing signal: `data` only for a single-project
   runtime, `member_data` only for a `ws:` runtime (its database is per member),
   `repo` only once it has a repo archive or a HEAD, and `home` only for a
   non-published runtime (`~/.ssh`, `~/.oci`, `~/.kube` live there). A kind that
   does not apply reports nothing at all.

   During a recycle the data step runs **last**, and a host capture that
   succeeds leaves the guest frozen until `destroy()` — so nothing can be
   written between the captured point and the VM going away. Any path that ends
   the recycle without destroying (a refusal, a failed teardown) thaws it first;
   `thaw` appears as a step in the recycle report when that happens.

## Reading a VM's state

On the host that runs it (`/vms` lists them; the `metal.host.id` on the journal
line names the host):

```bash
curl -s -H "Authorization: Bearer $METAL_CTRL_TOKEN" \
  "http://$(hostname -I | awk '{print $1}'):9900/vms" | jq '.assigned'
```

Per VM, look at:

| field | meaning |
|---|---|
| `backupCoverage` | per kind (`data` \| `member_data` \| `repo` \| `home`): `coveredAt`, plus `uncoveredMs` + `reason` once it is over the threshold — this is what the alert ticks on |
| `dataBackup.reason` | `sqlite_snapshot_failed` \| `disk_full` \| `export_too_large` \| `timeout` \| `guest_unreachable` \| `upload_failed` \| `export_failed` |
| `dataBackup.since` | when this streak (of this reason) began |
| `dataLastCoveredAt` | last time the durable archive was known to hold this state |
| `dataHostCaptureAt` | last successful host-side capture |
| `dataBackup.lossyKeys` | `raw/` and `recovered/` keys, when the capture found damaged pages |
| `staleDataRefused` | a recycle refused because the durable archive was older than retention |

## Capturing by hand (dry run first)

`POST /data-capture` exists on the **host agent** only (no agent tool). Dry run
takes the same clone and reports integrity + row counts per table with **no
upload**, so it is safe on a live VM:

```bash
curl -s -X POST -H "Authorization: Bearer $METAL_CTRL_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"projectId":"6692ddbf-80c8-48d1-b58e-4a231d06c4d5","dryRun":true}' \
  "http://$HOST:9900/data-capture" | jq
```

Response shape:

```json
{
  "runtimeKey": "ws:proj:6692ddbf-…",
  "ok": true, "dryRun": true, "quiesce": "guest-freeze", "reason": "dry-run",
  "targets": [{ "storageId": "6692ddbf-…", "integrity": "ok",
                "rows": 24155, "tables": { "users": 84, "turns": 1717, "…": 0 } }],
  "durationMs": 812
}
```

`integrity` is `ok` (vacuumed cleanly), `damaged` (SQLite says the pages are
bad), `unreadable` (could not even open it) or `missing` (no `prisma/dev.db`).
`quiesce` says how the guest was held still: `guest-freeze` (SHO-349 drive
freeze), `firecracker-pause`, or `stopped` for a dead VM.

**Named stop conditions — these mean the host cannot take this backup, and no
amount of retrying will change that:**

| `error` | what it means | what to do |
|---|---|---|
| `no_workspace_drive` | the VM keeps its files on the rootfs rather than a separate workspace drive, and a rootfs clone cannot be reflinked on these hosts. **The rootfs fallback is not implemented.** | the guest's own exporter is the only reader for this VM: fix or rotate it by another route. Report it here rather than retrying. |
| `no_reflink` | the host's filesystem cannot clone (not XFS/btrfs/ext4-with-reflink) | the capture is skipped by design: a full multi-GB copy with the guest frozen is an outage. Report the host. |
| `quiesce_timeout` | `cp` did not finish inside `METAL_HOST_DATA_CAPTURE_QUIESCE_MS` (default 5 s) and was killed, guest thawed | the drive is abnormally large or the device is slow/wedged. The guest is fine; do NOT raise the cap without a storage fix. |
| `capture_timeout` | the whole capture passed `METAL_HOST_DATA_CAPTURE_TIMEOUT_MS` (default 10 min) | the database is pathological. Nothing was written; compare a dry run's row counts before deciding. |
| `could not freeze or pause the guest` | neither the drive freeze nor the Firecracker pause succeeded | the VM is already wedged; `rescueFromDisk` reads a dead VM's disks without quiescing. |

Without `dryRun` the same call **uploads**: a clean database goes to the
canonical `{id}/project-data.tar.gz` under the slot's lineage guard; a damaged
one goes to `{id}/project-data/raw/<ts>.tar.gz` and, when the host has `sqlite3`,
`{id}/project-data/recovered/<ts>.tar.gz`. Those two are the only keys a corrupt
database ever writes — the canonical archive is left alone, because which copy a
VM restores from is a person's decision.

Compare a dry run against the durable archive's row counts before uploading
anything:

```bash
aws s3 cp --endpoint-url "$S3_ENDPOINT" \
  "s3://shogo-workspaces-production/6692ddbf-…/project-data.tar.gz" /tmp/pd.tgz
mkdir -p /tmp/pd && tar -xzf /tmp/pd.tgz -C /tmp/pd
sqlite3 /tmp/pd/prisma/dev.db \
  "select 'users', count(*) from users union all
   select 'turns', count(*) from turns union all
   select 'character_memories', count(*) from character_memories;"
```

## Why a recycle can refuse

`recycle` (including `force`) REFUSES when the data step did not land **and**
the durable archive is older than `METAL_DATA_ARCHIVE_MAX_STALE_MS` (default
7 d) or does not exist — step `data-stale`, HTTP 409,
`metal_recycle_refused_stale_data_total`, and `staleDataRefused` on `/status`.
A cold boot hydrates that archive, so replacing the VM would restore stale data
with a successful exit code: that is exactly how a forced recycle would have
rolled Samsara back to 19 November.

The only override names the exact archive an operator accepts:

```bash
curl -s -X POST -H "Authorization: Bearer $METAL_CTRL_TOKEN" -H 'Content-Type: application/json' \
  -d '{"projectId":"6692ddbf-…","force":true,"reason":"SHO-710 runbook",
       "acceptStaleDataArchive":"\"9884b1a76783797695807604307c15b3\""}' \
  "http://$HOST:9900/recycle"
```

A wrong or missing ETag is still refused. **Ask Russell before you use it.**

## The four workspaces

Read-only state as of 2026-12-11 (SigNoz `metal.host.id` + the durable bucket;
the hosts' own VM ids are host-local and were not readable from the agent
sandbox — get them from `/vms` on the host):

| project | name | runtime key(s) | host | durable `project-data.tar.gz` | daily points |
|---|---|---|---|---|---|
| `dce387b9-a75a-4e74-aaa1-3fe70352cfc1` | Studio Team | `ws:proj:dce387b9` | latitude-fra-2 | 2026-11-23T00:02:41Z `b2dba907…` 102,782 B | 2 (11-21, 11-22) |
| `6f15d23f-3532-4cd0-b28a-6dd07af786a4` | Coaching Institute OS | `ws:proj:6f15d23f` | latitude-fra-1 | 2026-11-19T17:17:54Z `61a172e9…` 25,357 B | 1 (11-18) |
| `043968e0-4b58-444e-a534-52a81a1891c4` | WebCraft Studio | `ws:proj:043968e0` | latitude-fra-3 | 2026-11-23T14:44:25Z `47fd64e1…` 952,641 B | 1 (11-22) |
| `6692ddbf-80c8-48d1-b58e-4a231d06c4d5` | Samsara App | **`ws:proj:6692ddbf` @ fra-3** and **`published:6692ddbf` @ fra-1** | fra-1 + fra-3 | 2026-11-19T12:31:15Z `9884b1a7…` 3,849,107 B | 3 (11-15…11-18) |
| `92caf1cd-cd20-4316-89ef-4fb3ace903ad` | New Project | `ws:proj:92caf1cd` | latitude-fra-1 | **fresh: 2026-12-09T22:22:18Z** `69ac9a69…` 194,037 B | 19 |

All five guests answered a plain 500 with **no `code`** — pre-#2204 guest code.
`92caf1cd` is the exception in outcome: its writable state is current and what
fails is `/pool/export` (home) and `/pool/export-repo` with `ENOSPC` while
writing into the **guest's** `/app/.shogo-spool` (rootfs full). It is an ENOSPC
visibility case now (its exports carry `code: disk_full` and `spoolFreeBytes`),
not a recovery case.

### 1. Samsara (`6692ddbf`) — the live one, ~3k req/h

The published site's user data is written by the **published-data** path, which
is separate from `snapshotSqlite` and was current:

```
play-samsara-api/data.tar.gz   2026-12-11T08:06:20Z  etag 3cc9ae5e…  4,661,461 B
```

So the site's write path is fine; the broken halves are the **dev VM's** and the
**published VM's** `snapshotSqlite`. Order of operations:

1. Deploy this change to the host(s). `apt-get install sqlite3` is part of
   `host-bootstrap.sh`, so a burst host gets it automatically; an existing host
   needs `apt-get install -y sqlite3` (or the capture reports
   `recover_unavailable` and only saves the raw copy).
2. `POST /data-capture {dryRun:true}` on fra-3 (`ws:proj:6692ddbf`) and fra-1
   (`published:6692ddbf`). Both must report `integrity: ok` **and** row counts
   at or above SHO-541's: `users ≥ 84`, `turns ≥ 1717`,
   `character_memories ≥ 17,854`.
3. If both are clean, let the periodic capture (or one non-dry `POST
   /data-capture`) write the canonical archive. This is non-destructive: it goes
   through the same lineage guard as any export, and the previous archive
   survives as the day's restore point.
4. Re-check: `dataLastCoveredAt` on `/status` is now, the canonical object's
   `LastModified` is today, and a fresh dry run still reports `ok`.
5. Then, and only then, let rotation take the **dev** VM in an idle window
   (`rotateStale` → pause/capture/destroy → cold boot onto the fixed rootfs).
   **Do not recycle `published:6692ddbf`** in the same window: it is serving
   users and it is not the VM the rotation needs.
6. Report the published-data object's freshness + integrity in the card thread.

If step 2 reports `damaged` on either runtime, stop. Post the `raw/` and
`recovered/` keys and the row-count diff, and ask Russell which copy the VM
restores from.

### 2. The three idle ones (`dce387b9`, `6f15d23f`, `043968e0`)

Zero user traffic; safe to clear, but still nothing is deleted:

1. `POST /data-capture {dryRun:true}` for each on its host. Record integrity and
   row counts.
2. Non-dry capture → canonical archive. Note the new ETag and `LastModified`.
3. Let rotation recycle the VM onto the current rootfs. The data step now passes
   either from the guest (if a newer rootfs already reached it) or from the host
   capture.
4. If a dry run reports `damaged`, stop and post the keys + diff. **Russell
   decides** which copy is restored and any delete waits for his OK here.

### 3. `92caf1cd` — ENOSPC, not corruption

Its writable state is current, so there is nothing to recover. What to do:

1. `curl -s .../vms | jq '.assigned["ws:proj:92caf1cd"].dataBackup'` — expect
   `{reason: "disk_full"}` if it is still failing, with `spoolFreeBytes` in the
   journal line.
2. The guest now sweeps the spool (5-minute grace), asks for a disk grow
   (`requestDiskAutoGrow({enospc:true})`) and retries once — on `/pool/export`
   and `/pool/export-repo` as well as `/pool/export-data`, because those two
   were the ones failing here. If it keeps failing, the drive is genuinely full
   of the project's own files: grow the instance tier
   (`POST /resize {workspaceDriveMiB}`) or clean the workspace with the owner.
   Nothing on the host needs to change.

### 4. `dfa1c20c` (dal) — 48 guest `ENOSPC` + 23 operation timeouts

The dal split-brain case from the 24 h recount. Two separate problems, and only
one of them is this runbook's:

1. **Rotation can never finish while the guest is out of space.** 48 of its 73
   failures were `ENOSPC` on `/pool/export`, which fails the data step of every
   rotation. The `/pool/export` → sweep → grow → retry path added here is what
   unblocks it: watch for a `disk_full` 500 *followed by* a successful export on
   the same host, then let rotation take the VM.
2. **The operation timeouts (23) are the split-brain symptom**, not a backup
   bug: a proxied call landing on the wrong runtime. That is SHO-699/#2483's
   territory — do not "fix" it by forcing a recycle here.
3. **Russell's `discardCopy` decision is still needed** and cannot be taken
   until the guest has space, because the two copies cannot be compared while
   one of them cannot be exported. Order: unblock the disk → dry-run capture on
   both copies → post the row counts → his call.

## After the rollout

* `MetalPoolDbUnsnapshottable` (SigNoz id `01a2565b-e386-7ef3-bc2d-1846c82195e5`)
  is the old logs-based rule that matched the word `malformed`. It is removed in
  this change (`terraform/modules/signoz/alerts/` no longer carries it) because
  it can only ever see ONE of the seven failure reasons and cannot see a repo,
  member or home backup at all.

  **The live rule is deleted as a deploy step, not by this merge.** Order:
  1. deploy the metal-agent to every production host;
  2. confirm the new signal arrives —
     `metal.host.counter{counter="metal_backup_uncovered_total"}` has series from
     every host (a covered fleet ticks nothing, so check the *series exist* on
     `/metrics` per host first: `curl -s $HOST:9900/metrics | grep backup_uncovered`);
  3. then `DELETE /api/v2/rules/01a2565b-e386-7ef3-bc2d-1846c82195e5`.

  Deleting it earlier opens a blind window on exactly the guests this card is
  about. (The sync script never deletes a rule SigNoz has and the directory does
  not — it reports it — so this has to be the explicit step above.)
* The lossy-capture keys have their own 30-day lifecycle rule
  (`cleanup-project-data-lossy-captures`) and count as `backups` storage.
  Deleting one early needs Russell's OK like any other data.
* This runbook **supersedes SHO-541's AC4** (the manual stop → copy → upload
  procedure). That procedure is no longer needed: the host captures from a
  paused clone, so the VM keeps serving until it is replaced.

## Desktop / cloud parity

None of this touches a Prisma model, an API route, or the desktop runtime: metal
has its own substrate and desktop has no pool, no rotation and no
`project-data.tar.gz`. `/data-capture` and `acceptStaleDataArchive` are
host-agent HTTP, deliberately not agent tools.

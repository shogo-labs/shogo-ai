# Multi-Region Bidirectional Logical Replication — Rollout Runbook

> **Historical / setup reference.** This runbook documents the original rollout
> of the replication mesh, which at the time spanned three regions
> (US / EU / India). As of **2026-07-07** the mesh is **two regions (US ↔ EU)**:
> `ap-mumbai-1` (India) was permanently decommissioned and removed from the
> publications, subscriptions, and CI guards. Treat every `india` / `oke-india`
> step below as obsolete. See `docs/runbooks/india-to-eu-migration.md`.

## Prerequisites

- `kubectl` configured for all 3 OKE clusters (US, EU, India)
- CNPG operator v1.25+ installed on all clusters
- `logical-replicator-credentials` K8s Secret created in `shogo-production-system` namespace in all 3 regions with the same password
- OCI Object Storage buckets created for India (`shogo-pg-backups-production-india`)

## Rollout Procedure

### Step 1: Delete EU and India Replica Clusters

Since production is not live, we destroy the old physical replicas.

```bash
# EU
kubectl --context oke-eu delete cluster platform-pg -n shogo-production-system

# India (if exists)
kubectl --context oke-india delete cluster platform-pg -n shogo-production-system
```

Wait for pods to terminate:

```bash
kubectl --context oke-eu wait --for=delete pod -l cnpg.io/cluster=platform-pg -n shogo-production-system --timeout=120s
kubectl --context oke-india wait --for=delete pod -l cnpg.io/cluster=platform-pg -n shogo-production-system --timeout=120s
```

### Step 2: Upgrade US Cluster to PG 18

Apply the updated US manifest. CNPG will perform a rolling `pg_upgrade`.

```bash
kubectl --context oke-us apply -f k8s/cnpg/production-us/platform-cluster.yaml
```

Monitor the upgrade:

```bash
kubectl --context oke-us get cluster platform-pg -n shogo-production-system -w
```

Wait until all instances report `ready` and PG version shows 18.x:

```bash
kubectl --context oke-us exec -n shogo-production-system platform-pg-1 -c postgres -- psql -U postgres -c "SELECT version();"
```

Verify logical replication parameters:

```bash
kubectl --context oke-us exec -n shogo-production-system platform-pg-1 -c postgres -- psql -U postgres -c "SHOW wal_level; SHOW track_commit_timestamp;"
```

### Step 3: Create LoadBalancer Services for US and EU

```bash
kubectl --context oke-us apply -f k8s/cnpg/production-us-oci/platform-pg-external.yaml
kubectl --context oke-eu apply -f k8s/cnpg/production-eu-oci/platform-pg-external.yaml
```

Each Service only admits the peer region's NAT gateway
(`loadBalancerSourceRanges`). The OCI CCM does not manage the LB subnet
security lists (`shogo-prod-public-sl`, `shogo-prod-eu-pub-sl`), so their
tcp/5432 ingress rules must list the same /32s by hand; never add
`0.0.0.0/0`. If a NAT gateway IP changes, update both places before the
subscription reconnects.

Wait for external IPs and note them:

```bash
kubectl --context oke-eu get svc platform-pg-external -n shogo-production-system -w
kubectl --context oke-india get svc platform-pg-external -n shogo-production-system -w
```

**Update the placeholder IPs** in the cluster manifests:

- In `production-us/platform-cluster.yaml`: replace `EU_LB_IP_PLACEHOLDER` and `INDIA_LB_IP_PLACEHOLDER`
- In `production-eu/platform-cluster.yaml`: replace `INDIA_LB_IP_PLACEHOLDER`
- In `production-india/platform-cluster.yaml`: replace `EU_LB_IP_PLACEHOLDER`

Re-apply the US manifest after updating IPs:

```bash
kubectl --context oke-us apply -f k8s/cnpg/production-us/platform-cluster.yaml
```

### Step 4: Create EU and India Standalone PG 18 Clusters

```bash
kubectl --context oke-eu apply -f k8s/cnpg/production-eu/platform-cluster.yaml
kubectl --context oke-india apply -f k8s/cnpg/production-india/platform-cluster.yaml
```

Wait for clusters to be ready:

```bash
kubectl --context oke-eu get cluster platform-pg -n shogo-production-system -w
kubectl --context oke-india get cluster platform-pg -n shogo-production-system -w
```

### Step 5: Run Prisma Migrations on EU and India

```bash
# Port-forward to each cluster's primary
kubectl --context oke-eu port-forward svc/platform-pg-rw 5433:5432 -n shogo-production-system &
kubectl --context oke-india port-forward svc/platform-pg-rw 5434:5432 -n shogo-production-system &

# Run migrations
DATABASE_URL="postgresql://shogo:<password>@localhost:5433/shogo" bunx prisma migrate deploy
DATABASE_URL="postgresql://shogo:<password>@localhost:5434/shogo" bunx prisma migrate deploy

# Kill port-forwards
kill %1 %2
```

### Step 6: Grant Replication Permissions

The GRANT contract is automated. `.github/workflows/deploy.yml` runs
`k8s/cnpg/logical-replication/grants.sql` on every deploy via a
`Reconcile logical replication GRANTs` step in each regional job, then
asserts the contract holds via a follow-up `Verify GRANT contract` step
that fails the deploy if any table in `public` is missing SELECT for
`logical_replicator`. The script installs:

1. A one-time sweep (`GRANT SELECT ON ALL TABLES`) for current state.
2. `ALTER DEFAULT PRIVILEGES FOR ROLE shogo` and `FOR ROLE postgres` so
   future tables created by either role auto-grant on `CREATE TABLE`.
3. An event trigger (`auto_grant_replicator_select`) that fires on every
   `CREATE TABLE` / `CREATE TABLE AS` / `SELECT INTO` in `public`,
   regardless of which role issued the DDL. The GRANT inside the trigger
   is wrapped in `BEGIN/EXCEPTION` so a GRANT failure cannot abort the
   migration.

The regression test in `.github/workflows/ci-cnpg.yml` verifies all three
properties on every PR.

#### The ownership contract (`enforce-table-ownership.sql`)

Migrations run as the unprivileged role `shogo`, and `ALTER TABLE` requires
the issuing role to **own** the table. DDL is not replicated, so each region
creates its own schema locally — normally as `shogo` via
`prisma migrate deploy`, which makes `shogo` the owner. But any ad-hoc
`CREATE TABLE` run as `postgres` on a secondary (e.g. an operator manually
creating a table to unblock a crash-looping apply worker) leaves a
`postgres`-owned table behind. The next migration that `ALTER`s it then fails
with `ERROR: must be owner of table <name>` (SQLSTATE `42501`), marks the
migration failed, and wedges every later deploy with P3009. This happened on
2026-05-31: `affiliate_commission_tiers` and 9 sibling tables were
`postgres`-owned on EU and India.

`k8s/cnpg/logical-replication/enforce-table-ownership.sql` closes that gap the
same way `grants.sql` closes the GRANT gap:

1. A sweep that reassigns every table/sequence in `public` not owned by
   `shogo` back to `shogo` (surgical — never `REASSIGN OWNED BY postgres`).
2. An event trigger (`enforce_table_owner_shogo_trg`, `SECURITY DEFINER`)
   that fires on every `CREATE TABLE` in `public` and reassigns the new table
   to `shogo`, regardless of which role issued the DDL. The reassignment is
   wrapped in `BEGIN/EXCEPTION` so a failure can never abort the migration.

Unlike the GRANT reconcile (which runs *after* migrations), the deploy
workflow runs ownership reconcile + a `Verify ownership contract` assertion
**before** `Run Prisma migrations` in every regional job — the migration
itself needs the ownership to already be correct. CI assertions D/E/F in
`ci-cnpg.yml` verify the sweep, the trigger, and the load-bearing EXCEPTION
handler on every PR.

**For bootstrap of a brand-new cluster** (first time, before the
deploy.yml step has ever run on that cluster), apply both contract SQL files
once manually so they exist before the first migration lands:

```bash
for ctx in oke-us oke-eu oke-india; do
  PRIMARY=$(kubectl --context $ctx get pods -n shogo-production-system \
      -l "cnpg.io/cluster=platform-pg,cnpg.io/instanceRole=primary" \
      -o jsonpath='{.items[0].metadata.name}')
  for sql in enforce-table-ownership grants; do
    kubectl --context $ctx exec -i -n shogo-production-system "$PRIMARY" \
      -c postgres -- psql -U postgres -d shogo \
      < k8s/cnpg/logical-replication/${sql}.sql
  done
done
```

**For incident response** when an existing cluster is in the failure mode
(missing GRANT → tablesync respawn → slot pool saturation), see issue
[#533](https://github.com/shogo-labs/shogo-ai/issues/533) for the full
three-step remediation (GRANT sweep + drop leaked slots + REFRESH
PUBLICATION).

### Step 7: Apply Publication CRDs

```bash
kubectl --context oke-us apply -f k8s/cnpg/production-us/platform-publication.yaml
kubectl --context oke-eu apply -f k8s/cnpg/production-eu/platform-publication.yaml
kubectl --context oke-india apply -f k8s/cnpg/production-india/platform-publication.yaml
```

Verify publications:

```bash
for ctx in oke-us oke-eu oke-india; do
  kubectl --context $ctx exec -n shogo-production-system platform-pg-1 -c postgres -- psql -U postgres -d shogo -c "SELECT * FROM pg_publication;"
done
```

### Step 8: Apply Subscription CRDs

```bash
# US subscriptions
kubectl --context oke-us apply -f k8s/cnpg/production-us/sub-from-eu.yaml
kubectl --context oke-us apply -f k8s/cnpg/production-us/sub-from-india.yaml

# EU subscriptions
kubectl --context oke-eu apply -f k8s/cnpg/production-eu/sub-from-us.yaml
kubectl --context oke-eu apply -f k8s/cnpg/production-eu/sub-from-india.yaml

# India subscriptions
kubectl --context oke-india apply -f k8s/cnpg/production-india/sub-from-us.yaml
kubectl --context oke-india apply -f k8s/cnpg/production-india/sub-from-eu.yaml
```

### Step 9: Conflict handling

PostgreSQL 18.3 mainline does **not** ship automatic per-row conflict
resolution for logical replication on the subscriber side. The
`INSERT_EXISTS_ACTION = last_update_wins` parameter that prior versions
of this runbook recommended does not exist (`ALTER SUBSCRIPTION ... SET
(insert_exists_action = ...)` returns `unrecognized subscription
parameter`). When a `conflict=insert_exists`, `update_origin_differs`,
or `update_exists` row arrives, the apply worker logs `ERROR` and
exits — Postgres restarts it ~3s later, it hits the same row, exits,
repeat. This crash-loop pins the slot and stalls every later
transaction in the WAL behind it (incident 2026-05-26 saw 3 GB of
backlog accumulate this way over 15 hours). The choices are:

1. **Resolve the underlying duplicate** (preferred when feasible —
   delete the older/wrong row on the subscriber so the apply succeeds),
   or
2. **Skip the offending transaction** with the LSN reported in the
   error message:

   ```sql
   -- LSN comes from the "finished at <X/Y>" suffix in the apply
   -- worker's ERROR log line.
   ALTER SUBSCRIPTION <sub> SKIP (lsn = '<X/Y>');
   ```

   Each `SKIP` advances the apply worker past exactly one transaction
   and discards every change in it. For tables like `storage_usage`
   where both regions independently write the same workspace ID, this
   is the documented unblock path.

A fast skip-loop using the most recent LSN from `pg_log` is in the
2026-05-26 incident notes; do not extract it into a tool until the
underlying `storage_usage`-style multi-master conflicts are addressed
at the application layer (mark those tables region-local so they don't
ride logical replication at all).

#### Reading the conflict out of the database (SHO-585)

Do not grep `kubectl logs --since=15m` for the LSN. The 2026-11-24 outage
proved the log is the wrong source: the error had aged out of the window, so
the watchdog concluded "no known-safe conflict" and re-enabled the
subscription, which failed again seconds later — for 10 hours. The failing
transaction is recoverable from the database, and this is what
`conflict-watchdog.yaml` now does on every run:

```sql
-- 1. Where our apply worker actually is, for the subscription's origin
--    (origin name is `pg_<suboid>`).
SELECT remote_lsn
FROM pg_replication_origin_status
WHERE external_id = 'pg_' || (SELECT oid FROM pg_subscription WHERE subname = 'sub_from_eu');

-- 2. Peek the publisher's slot over the subscription's OWN conninfo (that role
--    already holds REPLICATION). Peeking never advances the slot.
SELECT pg_logical_slot_peek_binary_changes(
  'sub_from_eu_slot', NULL, 200, 'proto_version', '1', 'publication_names', 'shogo_all_pub');
```

The first `Begin` message whose `final_lsn` is greater than `remote_lsn` is the
transaction the apply worker refused, and the `Relation`/`Insert`/`Update`
messages in it name the row. Decode a `Begin` into an LSN with

```sql
SELECT format('%s/%s',
  to_hex((('x'||encode(substring(data from 2 for 8),'hex'))::bit(64)::bigint >> 32)),
  to_hex((('x'||encode(substring(data from 2 for 8),'hex'))::bit(64)::bigint & 4294967295)));
```

(That is the whole of the `skip-loop.py` that was run by hand on 2026-11-25,
now in `conflict-watchdog.yaml` — the job prints
`WATCHDOG_SKIP sub= relation= lsn= keys=` and skips at exactly that LSN.)

Classify the conflict from PG18's own counters rather than from log text: a
rise in `pg_stat_subscription_stats.confl_insert_exists`,
`confl_update_exists` or `confl_multiple_unique_conflicts` between two runs is
the known-safe class. On a PostgreSQL without those columns the job falls back
to the log grep, which is why the outage was possible.

#### A stalled subscription (the mesh is silently down)

`conflict-watchdog` prints `REPLICATION_STALLED sub=<name> minutes=<n>` and
exits non-zero when a subscription's origin `remote_lsn` has not advanced for
`STALL_MIN` (15) minutes while the publisher still has WAL beyond it — whether
or not the subscription is enabled. The SigNoz alert `ReplicationStalled` pages
on that marker.

```bash
kubectl get jobs -n shogo-production-system | grep conflict-watchdog
kubectl logs -n shogo-production-system job/<newest> | grep -E 'REPLICATION_STALLED|WATCHDOG_'
```

* `WATCHDOG_PEER_UNREACHABLE` — the *publisher* is unreachable from here; check
  the peer region's API/DB before treating this side as broken.
* `WATCHDOG_ENABLE_BUDGET_EXHAUSTED` — the subscription has been disabled for an
  unknown reason `MAX_BLIND_ENABLE` (3) runs in a row and is deliberately left
  disabled. Read the conflict out of the database (above) and decide skip vs
  fix-the-row.
* `WATCHDOG_CONFLICT_NO_LSN` — the counters say a known-safe conflict happened
  but no LSN could be found; nothing was skipped on purpose.

`disable_on_error = true` flips the apply worker from "crash-restart
loop" to "stop on first error and stay disabled until an operator
runs `ALTER SUBSCRIPTION ... ENABLE`". This is the correct default for
production: a stopped subscription is loud (the
`replication-monitor` CronJob alerts on it), a crash-looping one is
silent. Apply once per subscription:

```bash
for ctx in oke-production-us oke-production-eu oke-production-india; do
  PRIMARY=$(kubectl --context "$ctx" get pods -n shogo-production-system \
    -l "cnpg.io/cluster=platform-pg,cnpg.io/instanceRole=primary" \
    -o jsonpath='{.items[0].metadata.name}')
  for sub in sub_from_us sub_from_eu sub_from_india; do
    kubectl --context "$ctx" exec -n shogo-production-system "$PRIMARY" \
      -c postgres -- psql -U postgres -d shogo -c \
      "ALTER SUBSCRIPTION $sub SET (disable_on_error = true);" 2>/dev/null || true
  done
done
```

### Step 10: Verify Subscription Health

```bash
for ctx in oke-us oke-eu oke-india; do
  echo "=== $ctx ==="
  kubectl --context $ctx exec -n shogo-production-system platform-pg-1 -c postgres -- psql -U postgres -d shogo -c "
    SELECT subname, pid, received_lsn, latest_end_time
    FROM pg_stat_subscription
    WHERE subname LIKE 'sub_from_%';
  "
done
```

All subscriptions should show a non-null `pid` (streaming).

### Step 11: Update EU/India Secrets to Point to Local DB

```bash
# EU — update postgres-credentials secret
kubectl --context oke-eu -n shogo-production-system create secret generic postgres-credentials \
  --from-literal=DATABASE_URL="postgresql://shogo:<password>@platform-pg-rw.shogo-production-system:5432/shogo" \
  --from-literal=username=shogo \
  --from-literal=password=<password> \
  --dry-run=client -o yaml | kubectl --context oke-eu apply -f -

# India — same pattern
kubectl --context oke-india -n shogo-production-system create secret generic postgres-credentials \
  --from-literal=DATABASE_URL="postgresql://shogo:<password>@platform-pg-rw.shogo-production-system:5432/shogo" \
  --from-literal=username=shogo \
  --from-literal=password=<password> \
  --dry-run=client -o yaml | kubectl --context oke-india apply -f -
```

Restart API pods to pick up new secrets:

```bash
kubectl --context oke-eu rollout restart ksvc/api -n shogo-production-system 2>/dev/null || \
  kubectl --context oke-eu delete pods -l serving.knative.dev/service=api -n shogo-production-system

kubectl --context oke-india rollout restart ksvc/api -n shogo-production-system 2>/dev/null || \
  kubectl --context oke-india delete pods -l serving.knative.dev/service=api -n shogo-production-system
```

### Step 12: Deploy Monitoring

```bash
for ctx in oke-us oke-eu oke-india; do
  kubectl --context $ctx apply -f k8s/cnpg/logical-replication/replication-monitor.yaml
done
```

### Step 13: Run Integration Tests

```bash
DB_URL_US="postgresql://shogo:<pw>@<US_DB_IP>:5432/shogo?sslmode=require" \
DB_URL_EU="postgresql://shogo:<pw>@<EU_LB_IP>:5432/shogo?sslmode=require" \
DB_URL_INDIA="postgresql://shogo:<pw>@<INDIA_LB_IP>:5432/shogo?sslmode=require" \
bun test e2e/replication/
```

All tests should pass. Pay attention to:
- Write propagation tests (< 10s timeout)
- Replication lag test (< 5s)
- Subscription health (all 6 subs streaming)

---

## Rollback Procedure

### Quick Rollback: Re-point APIs to US Primary

If replication is broken but US primary is healthy:

```bash
# EU — revert DATABASE_URL to US primary
kubectl --context oke-eu -n shogo-production-system create secret generic postgres-credentials \
  --from-literal=DATABASE_URL="postgresql://shogo:<password>@<US_DB_IP>:5432/shogo?sslmode=require" \
  --from-literal=username=shogo \
  --from-literal=password=<password> \
  --dry-run=client -o yaml | kubectl --context oke-eu apply -f -

# India — same
kubectl --context oke-india -n shogo-production-system create secret generic postgres-credentials \
  --from-literal=DATABASE_URL="postgresql://shogo:<password>@<US_DB_IP>:5432/shogo?sslmode=require" \
  --from-literal=username=shogo \
  --from-literal=password=<password> \
  --dry-run=client -o yaml | kubectl --context oke-india apply -f -

# Restart pods
kubectl --context oke-eu delete pods -l serving.knative.dev/service=api -n shogo-production-system
kubectl --context oke-india delete pods -l serving.knative.dev/service=api -n shogo-production-system
```

### Full Rollback: Recreate Physical Replicas

If bidirectional replication needs to be completely removed:

1. Drop all subscriptions:

```bash
for ctx in oke-us oke-eu oke-india; do
  for sub in sub_from_us sub_from_eu sub_from_india; do
    kubectl --context $ctx exec -n shogo-production-system platform-pg-1 -c postgres -- psql -U postgres -d shogo -c "
      DROP SUBSCRIPTION IF EXISTS $sub;
    " 2>/dev/null || true
  done
done
```

2. Delete EU/India standalone clusters
3. Recreate as physical replicas of US (revert to original manifests)
4. Re-point APIs back to US primary

---

## Schema Evolution: Adding a New Table

The publication is **self-maintaining** — it uses
`CREATE PUBLICATION ... FOR TABLES IN SCHEMA public` (driven by
`tablesInSchema: public` in the CNPG `Publication` CR), so any table created
in the `public` schema is automatically part of the publication on the
publisher side. There is **no per-region YAML to update** when migrations
add a new table.

What still has to happen:

1. `prisma migrate deploy` runs in every region (handled automatically by
   the deploy workflow — US via the API pod entrypoint, EU/India via
   `kubectl run prisma-migrate-*` jobs in `.github/workflows/deploy.yml`).
   These migrations must succeed in **every** region before any region's API
   ksvc rolls forward; the deploy workflow now treats EU/India migration
   failure as a hard error (was a silent `::warning::` until incident
   2026-05-26).
2. Each subscriber must `ALTER SUBSCRIPTION <name> REFRESH PUBLICATION`
   once after the publisher has applied the migration, so the new table is
   added to its subscription's table set. The deploy workflow does this
   automatically at the end of each region's deploy job
   (`Refresh logical replication subscriptions`).

### Why migrations cannot be skipped on subscribers

Replicating `_prisma_migrations` would let one region's migration row leak
to a peer that hasn't applied the DDL locally yet. Two failure modes
follow:

1. The publisher's seed-DML for the new table (e.g.
   `INSERT INTO affiliate_commission_tiers VALUES ...`) reaches the
   subscriber, finds the table missing locally, and crash-loops the apply
   worker — pinning the slot and stalling every other write in WAL behind
   it.
2. Even without seed-DML, the subscriber's own `prisma migrate deploy`
   sees a `_prisma_migrations` row with `finished_at` filled in (replicated
   from the publisher's UPDATE) and **skips applying the DDL locally**.
   The subscriber is then silently a schema behind, with a "successful"
   tracking row covering it up.

The fix in `k8s/cnpg/logical-replication/skip-replicated-migrations.sql`
installs a `BEFORE INSERT/UPDATE/DELETE` trigger on `_prisma_migrations`
in `ENABLE REPLICA TRIGGER` mode. It returns NULL — discarding any change
that arrives via the apply worker — while leaving local
`prisma migrate deploy` writes untouched. Each region's
`_prisma_migrations` then reflects only that region's own migration
history, which is what Prisma assumes. Applied on every deploy alongside
`grants.sql`.

If a region's deploy fails between migration and refresh, or two regions'
parallel deploys race so a refresh runs before the peer's migration, the
hourly `replication-monitor` CronJob will log a `Subscription Refresh
Staleness` warning. The fix is one command per stale subscription:

```bash
kubectl --context <ctx> exec -n shogo-production-system platform-pg-1 -c postgres -- \
  psql -U postgres -d shogo -c "ALTER SUBSCRIPTION <subname> REFRESH PUBLICATION;"
```

### Do not revert the publication to a hand-listed table set

The CI guard `bun run check:publication` rejects any PR that puts
`- table: { name: ... }` entries back into the publication YAML. The
hand-list is what caused incident #501 (api_keys + 25 other tables silently
absent from EU/India for weeks). The shape is intentionally non-negotiable.

## Multi-region migration rules

Three rules, all learned the hard way. `bun run check:migration-ids` enforces the
first and third in CI and `bun run check:multiregion` enforces the second's
schema half; `bun run check:publication` keeps the table lists honest.

### 1. Never derive a primary key from row content on a published table

Every region runs `prisma migrate deploy` against **its own** primary, but the
source tables it reads from have usually already been replicated. A key
computed from row content (`md5(deviceId || ':' || version)`, `'pa_1_' || "id"`,
any hash of columns) is therefore **identical in every region by construction** —
two independent writers mint the same primary keys.

That matters at tablesync, not at apply: when a table joins
`shogo_all_pub`, the subscriber runs a `COPY` of the whole table. The first row
whose key already exists locally aborts it:

```
duplicate key value violates unique constraint "<table>_pkey"
```

The `conflict-watchdog` **cannot** recover from this. It can skip a
*transaction*; it cannot skip a *tablesync COPY*, so it does not re-enable the
subscription — it exits non-zero and pages, and the subscription stays disabled
until someone repairs the rows and re-enables it by hand. Both regions also lose
the ability to converge, because each holds a row the other will never accept.

Use the model's `@default(cuid())` — omit `"id"` from the statement and let the
default fire — or a `gen_random_uuid()` expression that references no column.
The CI check reports `file:line` and the offending expression.

`LEGACY_EXEMPT` in `scripts/check-migration-derived-ids.ts` is the only way past
it, and it is a ledger of applied history rather than an escape hatch: an entry
names the already-applied migration **and** the later migration that rewrote its
ids to random ones, covers one table rather than the whole file, and is verified
on every run — a missing repair, a repair that rewrites nothing, or an entry
whose file no longer offends all fail the check. A migration written after the
check landed cannot be exempted; write the repair migration instead (see
`20261022120000_device_version_events_region_ids` and
`20261024100000_project_agents_random_ids`).

### 2. A unique index on non-region-scoped columns is the same poison pill

A random id is not enough. If a table carries `@@unique([deviceId, version])`,
two regions that both see one logical row (failover, or an opportunistic touch
on a read path) mint two ids for it, and the peer's apply hits a unique
violation it cannot resolve — `last_update_wins` has nothing to arbitrate,
because the keys differ but the unique columns do not. The apply worker aborts,
the watchdog SKIPs the transaction (data loss), and it does it again five
minutes later.

The fix is the shape `infra_snapshots` already uses and `device_version_events`
now uses: carry a `region` column and put it **in** the unique key —
`@@unique([region, deviceId, version])` — and write it on every insert from
`RAW_REGION_ID`. A peer's row is then a second tag for the same logical row
rather than a conflict, and the reader collapses the tags. Scope the column with
`region` or keep the table region-local; do not leave the unique index
non-region-scoped.

`region` must stay **NULL-able**. Pre-tagging rows have no honest value, and
NULLs are distinct in a Postgres (and SQLite) unique index, so they can never
collide across regions. A `NOT NULL DEFAULT 'legacy'` backfill would hand both
regions the same key and re-run the same outage on the next publish. Let the
application always write a region; let NULL mean "written before region
tagging".

### 3. A migration must not write rows into a published table

Every region runs `prisma migrate deploy` against its own primary, so a
migration that `INSERT`s, `UPDATE`s or `DELETE`s rows in a published table
writes the same logical rows twice. Random ids do not save it: the 2026-11-05
outage (SHO-344) was `20261104120000_sho308_published_environments` backfilling
`published_environments` in both regions with `gen_random_uuid()` ids — the ids
differed, but the `subdomain` unique index did not. EU's tablesync `COPY` of
US's rows died on `published_environments_subdomain_key`, `sub_from_us` was
disabled, and US→EU replication was down 3.5 hours.

`bun run check:migration-ids` now rejects any `INSERT`/`UPDATE`/`DELETE`/
`TRUNCATE` against a published table in a migration at or after `DML_GUARD_EPOCH`
(`20261105120000`). Earlier migrations are applied history and are exempt as a
block — there are ~30 of them, so a per-entry ledger would be unmaintainable.

Move the data change into an idempotent, primary-region-only post-deploy step
(or a job under `global-job-lock`) so one writer replicates it out. If a
backfill must run in a migration, scope it to rows this region owns and make it
a no-op on the peer.

### 4. How to move a table back onto the mesh

Region-local is a stopgap, not a resting state: while a table is out of
`shogo_all_pub`, every read that used to see the fleet only sees the region the
reader happens to be in. To rejoin one:

1. Make it safe first — the two rules above. Random (or region-scoped) keys, and
   `region` in any unique index.
2. Remove it from **all three** lists, or the guard will re-exclude it on the
   next deploy: the `region_local` array in `exclude-region-local-tables.sql`,
   `EXCLUDED_TABLES` in `replication-monitor.yaml`, and
   `INTENTIONALLY_UNPUBLISHED` in `scripts/check-publication-drift.ts`
   (`check:migration-ids` imports that last one — one source of truth).
3. Deploy. `deploy.yml` re-applies the exclude script, which publishes the table
   in every region, and then refreshes the subscriptions.
4. Verify membership and health afterwards:
   ```sql
   SELECT tablename FROM pg_publication_tables
   WHERE pubname = 'shogo_all_pub' AND tablename = '<table>';

   SELECT subname, subenabled FROM pg_subscription WHERE subname LIKE 'sub_from_%';

   SELECT subname, apply_error_count, sync_error_count
   FROM pg_stat_subscription_stats WHERE subname LIKE 'sub_from_%';
   ```
   `subenabled` must be true in every region, and both error counters must be
   unchanged from before the deploy.

`copy_data` decides whether the peer re-`COPY`s a table's existing rows — not
whether a region keeps its own history. `.github/workflows/deploy.yml` refreshes
EU's `sub_from_us` with the default `copy_data = true` (a plain
`REFRESH PUBLICATION`) and US's `sub_from_eu` with `copy_data = false`. A plain
refresh pulls the peer's already-replicated rows into the new table, which is how
a key that two regions computed identically aborts the sync. Since `20261022120000`
the device-version keys are region-scoped, so that `COPY` now **succeeds** — but
each region also imports the peer's ~226 pre-region rows as extra
`region IS NULL` copies (EU 226 → 454 measured on a scratch PG). Harmless only
because the adoption reader collapses by `deviceId`, so do not read it as licence
to copy freely. When refreshing by hand, prefer
`ALTER SUBSCRIPTION sub_from_us REFRESH PUBLICATION WITH (copy_data = false)`
unless the peer genuinely has no rows for that table yet.

#### Why US uses `copy_data = false` + a reconcile (SHO-648, 2026-12-01)

US cannot use a plain refresh: the copy would bring US's own rows back from EU
and fail on the primary key (the 2026-09-29 incident). But `copy_data = false`
means an EU row written **before** the refresh is never copied — 537
`shogo_credit_grants` lived only in EU after the v2.7.0 deploy. So the deploy now
does three things, in this order, in `deploy-eu`:

1. **EU, before its own refresh:** `check-eu-prerefresh-rows.sh` lists the
   relations `REFRESH PUBLICATION` would newly add to `sub_from_us` and fails if
   any of them already holds rows here. A copy would collide and leave
   `sub_from_us` **disabled** (that is what the 20 `lifecycle_email_sends` rows
   from EU's own `lifecycle-nurture` did on v2.7.0). The check runs while the
   subscription is still enabled, so a blocked deploy leaves the mesh intact.
2. **EU rollout waits:** the api ksvc is pinned to the image it already runs
   during `Apply Kubernetes manifests`, so no region serves a new migration and
   its crons until `Apply release images` — after the EU refresh, the EU tablesync
   verify, the US refresh and the reconcile.
3. **US, after the refresh:** the step snapshots `pg_subscription_rel` before and
   after, then `reconcile-new-replicated-tables.sh` streams every EU row of each
   newly added relation into `shogo_reconcile.stage` (UNLOGGED, outside `public`,
   so it is in no publication) and merges it with
   `INSERT … SELECT … ON CONFLICT (<pk>) DO NOTHING` inside a session that called
   `pg_replication_origin_session_setup('pg_' || sub_from_eu.oid)`. That origin is
   what makes `origin = none` on EU's `sub_from_us` decline to send the rows
   straight back. It then asserts zero staged primary keys are missing on US.

Re-running the reconcile by hand (safe, idempotent — it only inserts rows whose
primary key is absent):

```bash
# 1. What did the last refresh add? (on US)
kubectl --kubeconfig "$US_KUBECONFIG" exec -n "$NS" "$US_PRIMARY" -c postgres -- \
  psql -U postgres -d shogo -tAc "
    SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname)
    FROM pg_subscription_rel sr
    JOIN pg_class c ON c.oid = sr.srrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE sr.srsubid = (SELECT oid FROM pg_subscription WHERE subname = 'sub_from_eu')
    ORDER BY 1;" > /tmp/relations.txt

# 2. Reconcile them (one schema.table per line; inspect the list first)
US_KUBECONFIG="$US_KUBECONFIG" US_NS_SYSTEM="$NS" \
EU_NS_SYSTEM="$NS" EU_PG_PRIMARY="<eu primary pod>" \
  .github/scripts/reconcile-new-replicated-tables.sh /tmp/relations.txt
```

Both the refresh and the reconcile are fatal now — with `continue-on-error`
removed, a failed reconcile stops the deploy before EU rolls out.

### 4. The 2026-10-22 incident (three lines)

1. `20261021120000_add_device_version_events` backfilled ids as
   `'dve_' || md5("deviceId" || ':' || "deviceAppVersion")`, and the table was in
   `shogo_all_pub`. Both regions computed the same 456-ish keys from the same
   replicated `api_keys` (US 228, EU 226).
2. EU's tablesync `COPY` failed on its first row with a duplicate key on
   `device_version_events_pkey`, which disabled `sub_from_us`. US → EU
   replication was down **04:40Z–05:05Z** with a **540 MB** backlog, repaired by
   hand (publication/subscription refresh in both regions).
3. Fixed forward by `20261022120000_device_version_events_region_ids` (random
   ids + `@@unique([region, deviceId, version])`, table rejoins the mesh) and
   guarded now by `bun run check:migration-ids`, which rejects any migration
   that writes a content-derived id into a published table.

## Monitoring Queries

Run these on any region to check health:

```sql
-- Subscription status
SELECT subname, pid, received_lsn, latest_end_time
FROM pg_stat_subscription
WHERE subname LIKE 'sub_from_%';

-- Conflict stats (PG 18)
SELECT subname, apply_error_count, sync_error_count
FROM pg_stat_subscription_stats
WHERE subname LIKE 'sub_from_%';

-- Replication slot health
SELECT slot_name, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS wal_lag
FROM pg_replication_slots
WHERE slot_type = 'logical';

-- Table row counts (sanity check across regions)
SELECT 'users' AS tbl, count(*) FROM users
UNION ALL SELECT 'sessions', count(*) FROM sessions
UNION ALL SELECT 'projects', count(*) FROM projects
UNION ALL SELECT 'workspaces', count(*) FROM workspaces;
```

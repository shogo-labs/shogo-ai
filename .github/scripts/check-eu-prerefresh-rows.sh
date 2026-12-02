#!/usr/bin/env bash
# .github/scripts/check-eu-prerefresh-rows.sh <namespace>
#
# Refuse to REFRESH sub_from_us while a relation the refresh would newly add
# already holds rows in this (EU) region.
#
# Why: `ALTER SUBSCRIPTION … REFRESH PUBLICATION` (copy_data defaults to true)
# makes EU COPY every row of a newly published table from US. If EU already has
# rows in that table, the COPY dies on a duplicate key, the tablesync worker
# gives up, and Postgres DISABLES sub_from_us — the mesh stops streaming and the
# deploy fails halfway through. That is what happened on the v2.7.0 deploy
# (2026-12-01, REL-5): EU's lifecycle-nurture ran before this refresh and wrote
# 20 `lifecycle_email_sends` rows, so the initial copy of that table collided and
# took the subscription down with it.
#
# Failing here leaves sub_from_us ENABLED and names the tables that hold the
# blocking rows, so the operator reconciles those rows (or copies them by hand)
# instead of discovering a disabled subscription after the fact.
#
# Env:
#   PG_PRIMARY     US/EU primary pod — the one to exec into (required)
#   NS_SYSTEM      namespace (or pass as $1) (required)
#   PUBLICATION    default: shogo_all_pub
#   SUBSCRIPTION   default: sub_from_us
#   PSQL           default: "psql -U postgres -d shogo" (tests replace this)
#   KUBECTL        default: kubectl (tests replace this)
#
# Exit 0 = safe to refresh (no pending relation has local rows, or there is
# nothing pending), 1 = blocked, 2 = usage/plumbing error.

set -euo pipefail

NS="${1:-${NS_SYSTEM:-}}"
PUBLICATION="${PUBLICATION:-shogo_all_pub}"
SUBSCRIPTION="${SUBSCRIPTION:-sub_from_us}"
KUBECTL="${KUBECTL:-kubectl}"
PSQL_BIN="${PSQL_BIN:-psql}"

if [ -z "$NS" ] || [ -z "${PG_PRIMARY:-}" ]; then
  echo "usage: PG_PRIMARY=<pod> $0 <namespace>" >&2
  exit 2
fi

# `-tA` = tuples only, unaligned: one value per line, no padding to trim.
psql_tA() {
  "$KUBECTL" exec -n "$NS" "$PG_PRIMARY" -c postgres -- \
    "$PSQL_BIN" -U postgres -d shogo -v ON_ERROR_STOP=1 -tAc "$1"
}

if [ "$(psql_tA "SELECT count(*) FROM pg_subscription WHERE subname = '${SUBSCRIPTION}';")" = "0" ]; then
  echo "No ${SUBSCRIPTION} subscription on this cluster yet — nothing to refresh, nothing to guard."
  exit 0
fi

# `pg_publication_tables` resolves both a hand-listed publication and a
# `TABLES IN SCHEMA` one, which is why it is used instead of pg_publication_rel.
PENDING=$(psql_tA "
  SELECT quote_ident(pt.schemaname) || '.' || quote_ident(pt.tablename)
  FROM pg_publication_tables pt
  WHERE pt.pubname = '${PUBLICATION}'
    AND NOT EXISTS (
      SELECT 1
      FROM pg_subscription_rel sr
      WHERE sr.srsubid = (SELECT oid FROM pg_subscription WHERE subname = '${SUBSCRIPTION}')
        AND sr.srrelid = (quote_ident(pt.schemaname) || '.' || quote_ident(pt.tablename))::regclass
    )
  ORDER BY 1;
")

if [ -z "$PENDING" ]; then
  echo "✓ No new relations for ${SUBSCRIPTION} — the refresh will not copy any table."
  exit 0
fi

echo "Relations ${SUBSCRIPTION} will newly add on this refresh:"
printf '  %s\n' $PENDING

# A newline-joined string rather than an array: bash 3.2 (macOS) treats an empty
# array as unset under `set -u`, which made this exit 2 instead of 1.
BLOCKED=""
while IFS= read -r rel; do
  [ -z "$rel" ] && continue
  # A relation that does not exist locally cannot hold rows; guard the count so
  # a dropped table does not abort the check with a psql error.
  count=$(psql_tA "
    SELECT CASE WHEN to_regclass('${rel}') IS NULL THEN 0
                ELSE (SELECT count(*) FROM ${rel}) END;
  ")
  if [ "${count:-0}" != "0" ]; then
    BLOCKED="${BLOCKED}${rel} (${count} local row(s))
"
  fi
done <<<"$PENDING"

if [ -z "$BLOCKED" ]; then
  echo "✓ Every relation this refresh adds is empty here — no duplicate-key risk."
  exit 0
fi

echo "::error::Refusing to refresh ${SUBSCRIPTION}: the initial copy would collide with rows this region already wrote." >&2
while IFS= read -r entry; do
  if [ -n "$entry" ]; then echo "::error::  ${entry}" >&2; fi
done <<<"$BLOCKED"
cat >&2 <<'MSG'
::error::A REFRESH PUBLICATION with copy_data = true would COPY these tables from
::error::US and fail on a duplicate key, which leaves the subscription disabled
::error::(the v2.7.0 / REL-5 failure). Resolve the rows first, then re-run:
::error::  - if the local rows are duplicates of US's, delete them locally and let
::error::    the tablesync copy US's copy, or
::error::  - if they are rows only this region has, copy them to US by hand (the
::error::    same pg_replication_origin_session_setup('pg_<oid of sub_from_eu>')
::error::    trick reconcile-new-replicated-tables.sh uses), or
::error::  - if the table should not be replicated at all, exclude it from
::error::    shogo_all_pub (k8s/cnpg/logical-replication/exclude-region-local-tables.sql).
::error::sub_from_us is still ENABLED — this check runs before the REFRESH.
MSG
exit 1

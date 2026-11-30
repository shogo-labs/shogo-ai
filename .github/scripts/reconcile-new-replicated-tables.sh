#!/usr/bin/env bash
# .github/scripts/reconcile-new-replicated-tables.sh <added-relations-file>
#
# After `sub_from_eu REFRESH PUBLICATION WITH (copy_data = false)` on US, the
# relations that refresh ADDED received no initial copy — that is the whole point
# of copy_data = false (a copy would bring US's own rows back from EU and fail on
# the primary key, the 2026-09-29 incident). The cost is that any EU row written
# BEFORE the refresh never reaches US: 537 `shogo_credit_grants` were missing on
# US after the v2.7.0 deploy (2026-12-01, REL-5).
#
# This script closes that hole for exactly the relations the refresh added. For
# each one it:
#   1. creates an UNLOGGED staging table in the `shogo_reconcile` schema on US
#      (not `public`, so it is in no publication and cannot replicate),
#   2. streams EU's rows into it  (`COPY … TO STDOUT` | `COPY … FROM STDIN`),
#   3. INSERT … SELECT … ON CONFLICT (<pk>) DO NOTHING inside a session whose
#      replication origin is this subscription's (`pg_<suboid>`), because
#      `origin = none` on EU's sub_from_us then stops the rows being echoed
#      straight back to the region they came from,
#   4. asserts zero staged primary keys are still missing on US, and
#   5. drops the staging table.
#
# Steps 3 and 4 fail the deploy: a silent gap is what let 537 grants sit only in
# EU for hours.
#
# Input: one `schema.table` per line (from the refresh step; blank lines and
# `#` comments ignored).
#
# Env:
#   US_NS_SYSTEM, US_KUBECONFIG   US cluster + namespace (required)
#   EU_NS_SYSTEM, EU_KUBECONFIG   EU cluster + namespace (`--kubeconfig`)
#                                 (required; EU_KUBECONFIG empty = default)
#   US_PG_PRIMARY, EU_PG_PRIMARY  primary pod names (optional; looked up)
#   US_SUBSCRIPTION               default: sub_from_eu
#   KUBECTL                       default: kubectl (tests replace it)
#   PSQL_BIN                      default: psql (tests replace it)
#
# Exit 0 = every added relation reconciled and verified; 1 = a row is still
# missing or the stream failed; 2 = usage/plumbing error.

set -euo pipefail

RELATIONS_FILE="${1:-}"
US_NS="${US_NS_SYSTEM:-}"
EU_NS="${EU_NS_SYSTEM:-}"
US_KC="${US_KUBECONFIG:-}"
EU_KC="${EU_KUBECONFIG:-}"
SUB="${US_SUBSCRIPTION:-sub_from_eu}"
KUBECTL="${KUBECTL:-kubectl}"
PSQL_BIN="${PSQL_BIN:-psql}"
STAGING_SCHEMA="shogo_reconcile"
STAGING_TABLE="${STAGING_SCHEMA}.stage"

if [ -z "$RELATIONS_FILE" ] || [ -z "$US_NS" ] || [ -z "$EU_NS" ] || [ -z "$US_KC" ]; then
  echo "usage: US_NS_SYSTEM=… EU_NS_SYSTEM=… US_KUBECONFIG=… $0 <added-relations-file>" >&2
  exit 2
fi
if [ ! -f "$RELATIONS_FILE" ]; then
  echo "::error::added-relations file not found: $RELATIONS_FILE (the US refresh step writes it)" >&2
  exit 2
fi

find_primary() {
  local kubeconfig=$1 ns=$2
  local -a args=()
  if [ -n "$kubeconfig" ]; then args+=(--kubeconfig "$kubeconfig"); fi
  "$KUBECTL" ${args[@]+"${args[@]}"} get pods -n "$ns" \
    -l "cnpg.io/cluster=platform-pg,cnpg.io/instanceRole=primary" \
    -o jsonpath='{.items[0].metadata.name}'
}

US_POD="${US_PG_PRIMARY:-}"
[ -z "$US_POD" ] && US_POD=$(find_primary "$US_KC" "$US_NS")
EU_POD="${EU_PG_PRIMARY:-}"
if [ -z "$EU_POD" ]; then
  EU_POD=$(
    if [ -n "$EU_KC" ]; then find_primary "$EU_KC" "$EU_NS"; else find_primary "" "$EU_NS"; fi
  )
fi
if [ -z "$US_POD" ] || [ -z "$EU_POD" ]; then
  echo "::error::Could not resolve a platform-pg primary (US='${US_POD}' EU='${EU_POD}')" >&2
  exit 2
fi

us_psql() { "$KUBECTL" --kubeconfig "$US_KC" exec -n "$US_NS" "$US_POD" -c postgres -- "$PSQL_BIN" -U postgres -d shogo "$@"; }
eu_psql() {
  if [ -n "$EU_KC" ]; then
    "$KUBECTL" --kubeconfig "$EU_KC" exec -n "$EU_NS" "$EU_POD" -c postgres -- "$PSQL_BIN" -U postgres -d shogo "$@"
  else
    "$KUBECTL" exec -n "$EU_NS" "$EU_POD" -c postgres -- "$PSQL_BIN" -U postgres -d shogo "$@"
  fi
}

NORMALISED=$(mktemp)
trap 'rm -f "$NORMALISED"' EXIT
while IFS= read -r line; do
  line="${line%%#*}"
  line="$(printf '%s' "$line" | tr -d '[:space:]')"
  if [ -n "$line" ]; then printf '%s\n' "$line" >>"$NORMALISED"; fi
done <"$RELATIONS_FILE"

if [ ! -s "$NORMALISED" ]; then
  echo "✓ The US refresh added no relations — nothing to reconcile."
  exit 0
fi

REL_COUNT=$(wc -l <"$NORMALISED" | tr -d ' ')
echo "Reconciling EU rows for ${REL_COUNT} newly replicated relation(s):"
sed 's/^/  /' "$NORMALISED"

total_staged=0
while IFS= read -r rel; do
  echo "::group::${rel}"

  # ---- primary key ------------------------------------------------------
  # ON CONFLICT and the verification both need it. A table without one cannot be
  # de-duplicated, so refuse rather than guess.
  pk=$(us_psql -tAc "
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
    FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
    WHERE i.indrelid = '${rel}'::regclass AND i.indisprimary;
  ")
  if [ -z "$pk" ]; then
    echo "::error::${rel} has no primary key; cannot reconcile without one" >&2
    echo "::endgroup::"
    exit 1
  fi
  echo "  primary key: ${pk}"

  # ---- staging table ----------------------------------------------------
  # UNLOGGED and outside `public`: it is in no publication (so it cannot
  # replicate) and it disappears if the process dies mid-copy.
  us_psql -v ON_ERROR_STOP=1 -c "
    CREATE SCHEMA IF NOT EXISTS ${STAGING_SCHEMA};
    DROP TABLE IF EXISTS ${STAGING_TABLE};
    CREATE UNLOGGED TABLE ${STAGING_TABLE} AS SELECT * FROM ${rel} WITH NO DATA;
  " >/dev/null

  # ---- stream EU's rows -------------------------------------------------
  # COPY text format is byte-stable across the two clusters and needs no temp
  # file on the runner: EU writes to stdout, US consumes stdin.
  eu_psql -v ON_ERROR_STOP=1 -c "COPY (SELECT * FROM ${rel}) TO STDOUT" \
    | us_psql -v ON_ERROR_STOP=1 -c "COPY ${STAGING_TABLE} FROM STDIN" >/dev/null

  # ---- origin + insert --------------------------------------------------
  # One psql session, so the origin is set before the INSERT. `pg_<suboid>` is
  # the origin name the sub_from_eu apply worker created; setting it here marks
  # these rows as "came from EU", and `origin = none` on EU's sub_from_us then
  # declines to send them back.
  us_psql -v ON_ERROR_STOP=1 -f - >/dev/null <<SQL
SELECT pg_replication_origin_session_setup('pg_' || oid)
  FROM pg_subscription
 WHERE subname = '${SUB}';
INSERT INTO ${rel} SELECT * FROM ${STAGING_TABLE} ON CONFLICT (${pk}) DO NOTHING;
SQL

  # ---- verify -----------------------------------------------------------
  staged=$(us_psql -tAc "SELECT count(*) FROM ${STAGING_TABLE};")
  missing=$(us_psql -tAc "
    SELECT count(*)
    FROM ${STAGING_TABLE} s
    WHERE NOT EXISTS (
      SELECT 1 FROM ${rel} t WHERE (t.${pk//, /, t.}) = (s.${pk//, /, s.})
    );
  ")
  total_staged=$((total_staged + staged))
  if [ "$missing" != "0" ]; then
    echo "::error::${rel}: ${missing} of ${staged} EU primary key(s) are still missing on US after the reconcile" >&2
    us_psql -c "
      SELECT s.* FROM ${STAGING_TABLE} s
      WHERE NOT EXISTS (SELECT 1 FROM ${rel} t WHERE (t.${pk//, /, t.}) = (s.${pk//, /, s.}))
      LIMIT 20;
    " >&2 || true
    echo "::endgroup::"
    exit 1
  fi
  echo "  ✓ ${staged} EU row(s) staged, 0 primary keys missing on US"

  us_psql -c "DROP TABLE IF EXISTS ${STAGING_TABLE};" >/dev/null
  echo "::endgroup::"
done <"$NORMALISED"

echo "✓ Reconciled ${total_staged} EU row(s) across ${REL_COUNT} relation(s)."

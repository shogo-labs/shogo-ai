#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Shogo Technologies, Inc.
#
# GET a path through this cluster's Kourier ingress and print the HTTP status
# ("000" when nothing answered). The body goes to the optional second argument.
#
#   DOMAIN=studio.shogo.ai ingress-get.sh /api/health [body-file]
#
# The load balancers only accept Cloudflare, so a GitHub runner cannot reach
# their public IP, and the public hostname may answer from the other region.
# A port-forward authenticates with the cluster API and stays in this region.
set -uo pipefail

REQUEST_PATH=${1:?usage: ingress-get.sh <path> [body-file]}
BODY_FILE=${2:-/dev/null}
: "${DOMAIN:?DOMAIN is required}"

LOG=$(mktemp)
kubectl port-forward -n kourier-system svc/kourier :80 >"$LOG" 2>&1 &
PF=$!
trap 'kill "$PF" 2>/dev/null; wait "$PF" 2>/dev/null; rm -f "$LOG"' EXIT

PORT=
for _ in $(seq 1 "${INGRESS_FORWARD_TRIES:-75}"); do
  PORT=$(sed -nE 's/^Forwarding from 127\.0\.0\.1:([0-9]+) .*/\1/p' "$LOG" | head -1)
  [ -n "$PORT" ] && break
  kill -0 "$PF" 2>/dev/null || break
  sleep 0.2
done
if [ -z "$PORT" ]; then
  echo "ingress-get: port-forward to kourier failed: $(tr '\n' ' ' <"$LOG")" >&2
  echo 000
  exit 0
fi

STATUS=$(curl -s -o "$BODY_FILE" -w '%{http_code}' --connect-timeout 5 --max-time 20 \
  -H "Host: $DOMAIN" "http://127.0.0.1:${PORT}${REQUEST_PATH}") || STATUS=000
echo "$STATUS"

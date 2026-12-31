#!/usr/bin/env bash
# .github/scripts/render-overlay.sh <environment>
#
# Render k8s/overlays/<environment> with its deploy-time placeholders filled
# in, and print the manifests on stdout (nothing at all on failure).
#
# kustomize drops the quotes around `value: "X_PLACEHOLDER"`, so every value is
# written back quoted. Unquoted, a numeric value (the Facebook Pixel ID) reaches
# the API server as a number, and Knative rejects a non-string env value.
#
# API_IMAGE is the image the api ksvc ALREADY runs (`Save current images`), not
# the release: leaving the api out of the overlay's `images:` list means a
# `kubectl apply` here cannot roll the api onto the release before the region has
# migrated and refreshed its replication subscriptions (SHO-648 — v2.7.0 served
# from EU at 16:58Z, before `Refresh logical replication subscriptions`, and re-sent
# 20 lifecycle emails). On a first deploy there is no current image, so the
# caller passes the release image instead. Overlays whose api still carries a
# literal image (staging) need no API_IMAGE and ignore it.
#
# Env: RUNTIME_IMAGE (required), API_IMAGE, APP_VERSION, GA4_MEASUREMENT_ID,
#      FB_PIXEL_ID, SHOGO_EDGE_ORIGIN_MODE

set -euo pipefail

ENVIRONMENT="${1:?usage: $0 <environment>}"
: "${RUNTIME_IMAGE:?RUNTIME_IMAGE required}"
API_IMAGE="${API_IMAGE:-}"

for name in RUNTIME_IMAGE API_IMAGE APP_VERSION GA4_MEASUREMENT_ID FB_PIXEL_ID SHOGO_EDGE_ORIGIN_MODE; do
  value="${!name:-}"
  if [[ ! "$value" =~ ^[A-Za-z0-9_.:/@+-]*$ ]]; then
    echo "::error::$name contains characters that can't be rendered into a manifest" >&2
    exit 1
  fi
done

placeholder() { printf 's#(value: )"?%s"?$#\\1"%s"#' "$1" "$2"; }
# The api image is a YAML scalar, not an env value, so it renders unquoted.
# `[[:space:]]` rather than `\s`: BSD sed has no `\s`, and this script runs on
# both the macOS dev box and ubuntu-latest.
image_placeholder() { printf 's#^([[:space:]]*image: )"?%s"?$#\\1%s#' "$1" "$2"; }

RENDERED=$(kubectl kustomize "k8s/overlays/${ENVIRONMENT}/" | sed -E \
  -e "$(image_placeholder API_IMAGE_PLACEHOLDER "${API_IMAGE:-API_IMAGE_PLACEHOLDER}")" \
  -e "$(placeholder RUNTIME_IMAGE_PLACEHOLDER "$RUNTIME_IMAGE")" \
  -e "$(placeholder SHOGO_APP_VERSION_PLACEHOLDER "${APP_VERSION:-}")" \
  -e "$(placeholder APP_VERSION_PLACEHOLDER "${APP_VERSION:-}")" \
  -e "$(placeholder GA4_MEASUREMENT_ID_PLACEHOLDER "${GA4_MEASUREMENT_ID:-}")" \
  -e "$(placeholder FB_PIXEL_ID_PLACEHOLDER "${FB_PIXEL_ID:-}")" \
  -e "$(placeholder SHOGO_EDGE_ORIGIN_MODE_PLACEHOLDER "${SHOGO_EDGE_ORIGIN_MODE:-}")")

if left=$(grep -n '_PLACEHOLDER' <<<"$RENDERED"); then
  echo "::error::Unrendered placeholder(s) in k8s/overlays/${ENVIRONMENT}:" >&2
  if grep -q 'API_IMAGE_PLACEHOLDER' <<<"$left"; then
    echo "::error::This environment's api ksvc is rendered from API_IMAGE_PLACEHOLDER, so API_IMAGE must be set (the image it runs now, or the release image on a first deploy)." >&2
  fi
  echo "$left" >&2
  exit 1
fi

printf '%s\n' "$RENDERED"

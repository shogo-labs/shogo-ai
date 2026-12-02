#!/usr/bin/env bash
# Shoot the App Store / Play screenshot set from the app's own web build.
#
#   bash scripts/ci/store-captures.sh                 # boot a stack, seed, capture, render
#   STORE_CAPTURES_STACK=0 bash scripts/ci/store-captures.sh   # use an API already running
#
# There is one capture path: `expo export --platform web` served as a static SPA,
# driven by Playwright (apps/mobile/store-assets/capture.ts) against a throwaway
# local-mode stack that apps/mobile/store-assets/seed.ts fills. That is why this
# runs on ubuntu in CI — no Xcode, no simulator, no Android SDK.
#
#   STORE_CAPTURE_PORT  SPA port the capture run serves on      (default 8010)
#   STORE_CAPTURES_API_PORT  API port                          (default 8002)
#   STORE_CAPTURES_DEVICES   forwarded to capture.ts           (e.g. --ios-6.9)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STORE_ASSETS="$ROOT/apps/mobile/store-assets"
OUT="$ROOT/test-results/store-captures"
export API_PORT="${STORE_CAPTURES_API_PORT:-8002}"
export STORE_CAPTURE_PORT="${STORE_CAPTURE_PORT:-8010}"
export STORE_SEED_API="${STORE_SEED_API:-http://localhost:$API_PORT}"
DB="${STORE_CAPTURES_DB:-$OUT/seed.db}"
mkdir -p "$OUT"

# A capture or render failure must not leave the throwaway API listening: the next
# run would push the schema into a database an orphaned process still holds open.
cleanup() {
  if [ -f "$OUT/api.pid" ]; then
    kill "$(cat "$OUT/api.pid")" 2>/dev/null || true
    rm -f "$OUT/api.pid"
  fi
}
trap cleanup EXIT

if [ ! -f "$ROOT/apps/mobile/dist/index.html" ]; then
  echo "::group::web build"
  (cd "$ROOT" && bun run store-assets:web)
  echo "::endgroup::"
fi

if [ "${STORE_CAPTURES_STACK:-1}" = "1" ]; then
  echo "::group::seeded demo stack (:${API_PORT})"
  rm -f "$DB"
  (cd "$ROOT" && bun x prisma db push --schema=prisma/schema.local.prisma --url "file:$DB" --accept-data-loss >/dev/null)
  # `--conditions=development` resolves the workspace SDK from source: an agent
  # checkout has a stale packages/sdk dist, and the API dies at import without it
  # (missing exports). CI installs the built package, so this is a no-op there.
  (
    cd "$ROOT"
    SHOGO_LOCAL_MODE=true \
    DATABASE_URL="file:$DB" \
    BETTER_AUTH_SECRET=store-captures-secret-0123456789abcdef \
    BETTER_AUTH_URL="http://localhost:$API_PORT" \
    RATE_LIMIT_GLOBAL_MAX=100000 \
    RATE_LIMIT_AUTH_MAX=100000 \
    NODE_ENV=development \
      bun --no-env-file --conditions=development apps/api/src/entry.ts > "$OUT/api.log" 2>&1 &
    echo $! > "$OUT/api.pid"
  )
  # seed.ts waits for /api/health itself, so it doubles as the readiness probe.
  (
    cd "$ROOT"
    STORE_SEED_OUT="$OUT/seed.json" bun --no-env-file apps/mobile/store-assets/seed.ts
  )
  echo "::endgroup::"
fi

[ -f "$OUT/seed.json" ] || { echo "::error::no $OUT/seed.json — run with STORE_CAPTURES_STACK=1"; exit 1; }

echo "::group::capture"
# The device flags are one shell-quoted argument list on purpose: the CI input is
# `--ios-6.9` and friends, not a single device name.
# shellcheck disable=SC2086
(cd "$ROOT" && bun --no-env-file apps/mobile/store-assets/capture.ts ${STORE_CAPTURES_DEVICES:-})
echo "::endgroup::"

echo "::group::render"
# shellcheck disable=SC2086
(cd "$ROOT" && bun --no-env-file apps/mobile/store-assets/render.ts ${STORE_CAPTURES_DEVICES:-})
echo "::endgroup::"

echo "captures in $STORE_ASSETS/captures:"
find "$STORE_ASSETS/captures" -name '*.png' | sort
echo "slides in $STORE_ASSETS/out:"
find "$STORE_ASSETS/out" -name '*.png' | sort
echo "review strips in $STORE_ASSETS/contact:"
find "$STORE_ASSETS/contact" -name '*.png' | sort

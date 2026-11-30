#!/usr/bin/env bash
# Seed the demo workspace and shoot every store slide on a booted simulator or
# emulator. One call per device, so the same flow produces the iPhone, iPad and
# Play sets.
#
#   STORE_CAPTURES_STACK=1 PLATFORM=ios DEVICE=udid APP_ID=ai.shogo.app \
#     PREFIX=ios-6.9 bash scripts/ci/store-captures.sh
#
# STORE_CAPTURES_STACK=1 boots a throwaway local-mode stack (SQLite + the API on
# :8002) and seeds it once per job; the app under test must already be installed
# and must have been built with EXPO_PUBLIC_API_URL pointing at that stack.
#
# Screenshots land in apps/mobile/store-assets/captures/<device>/<slide>.png,
# which is what `bun run store-assets` renders from.
set -euo pipefail

: "${PLATFORM:?set PLATFORM=ios|android}"
: "${APP_ID:?set APP_ID}"
: "${PREFIX:?set PREFIX (the captures/ folder name)}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STORE_ASSETS="$ROOT/apps/mobile/store-assets"
CAPTURES="$STORE_ASSETS/captures/$PREFIX"
FLOW="$ROOT/apps/mobile/.maestro/store-captures.yaml"
OUT="${MAESTRO_OUT:-$ROOT/test-results/store-captures}"
export API_PORT="${STORE_CAPTURES_API_PORT:-8002}"
DB="${STORE_CAPTURES_DB:-$ROOT/test-results/store-captures.db}"
mkdir -p "$CAPTURES" "$OUT"

api_url() {
  # The Android emulator reaches the host's loopback through 10.0.2.2.
  if [ "$PLATFORM" = android ]; then echo "http://10.0.2.2:$API_PORT"; else echo "http://localhost:$API_PORT"; fi
}

if [ "${STORE_CAPTURES_STACK:-0}" = "1" ]; then
  echo "::group::seeded demo stack (:${API_PORT})"
  rm -f "$DB"
  (
    cd "$ROOT"
    bun x prisma db push --schema=prisma/schema.local.prisma --url "file:$DB" --accept-data-loss >/dev/null
  )
  (
    cd "$ROOT"
    SHOGO_LOCAL_MODE=true \
    DATABASE_URL="file:$DB" \
    BETTER_AUTH_SECRET=store-captures-secret \
    BETTER_AUTH_URL="http://localhost:$API_PORT" \
    RATE_LIMIT_GLOBAL_MAX=100000 \
    RATE_LIMIT_AUTH_MAX=100000 \
    NODE_ENV=development \
      bun --no-env-file apps/api/src/entry.ts > "$OUT/api.log" 2>&1 &
    echo $! > "$OUT/api.pid"
  )
  # seed.ts waits for /api/health itself, so it doubles as the readiness probe.
  (
    cd "$ROOT"
    STORE_SEED_API="http://localhost:$API_PORT" STORE_SEED_OUT="$OUT/seed.json" \
      bun apps/mobile/store-assets/seed.ts
  )
  echo "::endgroup::"
fi

SEED="$OUT/seed.json"
[ -f "$SEED" ] || { echo "::error::no $SEED — run the stack step first"; exit 1; }
chat() { jq -r --arg id "$1" '.chats[$id] // empty' "$SEED"; }

# `buddy` takes no chat: the flow reaches that sheet from a chat header.
for id in build week receipt trip numbers leads; do
  [ -n "$(chat "$id")" ] || { echo "::error::seed has no chat for $id"; exit 1; }
done

if [ "$PLATFORM" = ios ]; then
  xcrun simctl ui booted appearance dark
  # 9:41, full battery, a clean signal: what every store screenshot shows.
  xcrun simctl status_bar booted override --time "9:41" --batteryState charged \
    --batteryLevel 100 --cellularMode active --cellularBars 4 --wifiBars 3
fi

echo "::group::maestro ($PREFIX)"
cd "$OUT"
maestro ${DEVICE:+--device "$DEVICE"} test \
  --format junit --output "$OUT/$PREFIX.xml" \
  --debug-output "$OUT/debug-$PREFIX" \
  -e APP_ID="$APP_ID" \
  -e PREFIX="$PREFIX" \
  -e CHAT_BUILD="$(chat build)" \
  -e CHAT_WEEK="$(chat week)" \
  -e CHAT_RECEIPT="$(chat receipt)" \
  -e CHAT_TRIP="$(chat trip)" \
  -e CHAT_NUMBERS="$(chat numbers)" \
  -e CHAT_LEADS="$(chat leads)" \
  "$FLOW"
echo "::endgroup::"

# takeScreenshot writes <PREFIX>-<slide>.png into the working directory.
for file in "$OUT/$PREFIX"-*.png; do
  [ -e "$file" ] || continue
  slide="$(basename "$file" "$PREFIX-")"
  slide="${slide%.png}"
  mv "$file" "$CAPTURES/$slide.png"
done

echo "captures in $CAPTURES:"
ls -1 "$CAPTURES"

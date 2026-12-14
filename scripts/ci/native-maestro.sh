#!/usr/bin/env bash
# Run apps/mobile/.maestro/smoke.yaml against an already-booted simulator
# (PLATFORM=ios) or emulator (PLATFORM=android) that has the app installed,
# once in light and once in dark appearance. Screenshots and JUnit reports
# land in $MAESTRO_OUT.
#
# EMAIL and PASSWORD are REQUIRED (SHO-728). The flow signs in and then proves
# the session survives a relaunch; if the credentials are missing Maestro skips
# those steps and the run would pass without testing the thing that broke. The
# account comes from `scripts/ci/native-e2e-account.ts`, minted per run.
set -euo pipefail

: "${APP_ID:?set APP_ID}"
: "${PLATFORM:?set PLATFORM=ios|android}"
: "${EMAIL:?set EMAIL (mint one with scripts/ci/native-e2e-account.ts)}"
: "${PASSWORD:?set PASSWORD (mint one with scripts/ci/native-e2e-account.ts)}"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FLOW="$ROOT/apps/mobile/.maestro/smoke.yaml"
OUT="${MAESTRO_OUT:-$ROOT/maestro-out}"
mkdir -p "$OUT"

appearance() {
  if [ "$PLATFORM" = ios ]; then
    xcrun simctl ui booted appearance "$1"
  else
    adb shell cmd uimode night "$([ "$1" = dark ] && echo yes || echo no)"
  fi
}

# System dialogs an AVD raises on its own — "Pixel Launcher isn't responding",
# the call-screen permission prompt — sit above the app and make every node of
# it invisible to uiautomator. A red round costs ~40 minutes, so they are
# cleared rather than tolerated.
quiet_system_dialogs() {
  [ "$PLATFORM" = android ] || return 0
  adb shell settings put global hide_error_dialogs 1 >/dev/null 2>&1 || true
  adb shell settings put secure anr_show_background 0 >/dev/null 2>&1 || true
}

run_flow() {
  local mode="$1"
  (cd "$OUT" && maestro test \
    --test-output-dir "$OUT/run-$PLATFORM-$mode" \
    --format junit --output "$OUT/$PLATFORM-$mode.xml" \
    --debug-output "$OUT/debug-$PLATFORM-$mode" \
    -e APP_ID="$APP_ID" \
    -e EMAIL="$EMAIL" \
    -e PASSWORD="$PASSWORD" \
    -e MESSAGE="native smoke $PLATFORM $mode $(date +%s)" \
    -e SHOT_PREFIX="$PLATFORM-$mode" \
    "$FLOW")
}

capture_failure() {
  local mode="$1"
  if [ "$PLATFORM" = ios ]; then
    xcrun simctl io booted screenshot "$OUT/$PLATFORM-$mode-failure.png" || true
    find "$HOME/Library/Logs/DiagnosticReports" -name 'Shogo*' -newer "$FLOW" \
      -exec cp {} "$OUT/" \; 2>/dev/null || true
  else
    adb exec-out screencap -p > "$OUT/$PLATFORM-$mode-failure.png" || true
  fi
}

# Put the device back to "never signed in" between runs (SHO-728).
#
# The flow starts with `launchApp: clearState: true`, but Maestro's clearState
# is Android-only: on iOS it is ignored, and even an uninstall would not help,
# because the session cookie lives in the keychain (`expo-secure-store`), which
# outlives the app. So the first mode signed in, its sign-out step was skipped
# (an iOS phone layout has no profile rail), and the second mode relaunched into
# a signed-in app and failed the flow's own "Log in or sign up with email is
# visible" assertion — run 49309233912, where light passed in 7m58s and dark
# never reached sign-in. `simctl keychain reset` is the only way to clear it
# (Xcode 14+). Android keeps clearState, which clears the app's data for real.
reset_session() {
  if [ "$PLATFORM" = ios ]; then
    xcrun simctl terminate booted "$APP_ID" >/dev/null 2>&1 || true
    if ! xcrun simctl keychain booted reset; then
      echo "::error::could not reset the simulator keychain; the next run would start signed in"
      return 1
    fi
  else
    adb shell am force-stop "$APP_ID" >/dev/null 2>&1 || true
  fi
}

quiet_system_dialogs
status=0
for mode in light dark; do
  appearance "$mode"
  echo "::group::maestro ($PLATFORM, $mode)"
  if ! reset_session; then
    status=1
    continue
  fi
  # `takeScreenshot` writes into Maestro's own output directory, not the CWD:
  # without this flag the images land under `~/.maestro/tests/<session>/<flow>/`
  # and the artifact ships JUnit XML only (run 49283101091's Android lane went
  # green with no step screenshots in it).
  if ! run_flow "$mode"; then
    # One retry, with the system dialogs cleared first. Run 49290131661 failed
    # both modes on "Log in or sign up with email is visible" while the failure
    # screenshot showed an unresponsive Pixel Launcher dialog over a landing
    # screen that had rendered fine — a harness flake, not the product. A real
    # regression fails both attempts, so this cannot hide one.
    echo "::warning::maestro ($PLATFORM, $mode) failed; clearing system dialogs and retrying once"
    quiet_system_dialogs
    # A retry has to start from a signed-out device too: the first attempt may
    # have signed in and died later, and the flow opens on the login screen.
    reset_session || true
    sleep 5
    if ! run_flow "$mode"; then
      status=1
      capture_failure "$mode"
    fi
  fi
  # Belt and braces: whatever still went to the default location comes along.
  if [ -d "$HOME/.maestro/tests" ]; then
    find "$HOME/.maestro/tests" -name '*.png' -newer "$FLOW" \
      -exec cp {} "$OUT/" \; 2>/dev/null || true
  fi
  echo "::endgroup::"
done

# The upload step used to ship a 762-byte artifact because the PNGs went
# somewhere other than $OUT and only the JUnit XML was collected. Copy anything
# left next to the flows, then fail loudly when there are no step images at all
# — a screenshot report with none of the steps in it is not evidence the flow ran.
if [ -d "$ROOT/apps/mobile/.maestro" ]; then
  find "$ROOT/apps/mobile/.maestro" -maxdepth 1 -name '*.png' \
    -exec cp {} "$OUT/" \; 2>/dev/null || true
fi
shots=$(find "$OUT" -name '*.png' | wc -l | tr -d ' ')
echo "screenshots: $shots"
find "$OUT" -name '*.png' | head -5 | sed 's/^/  /'
if [ "$shots" -lt 4 ]; then
  echo "::error::expected at least 4 screenshots per mode in $OUT, found $shots"
  status=1
fi

exit "$status"

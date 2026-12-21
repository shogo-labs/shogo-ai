#!/usr/bin/env bash
# Refuse to put a native build in front of users unless a signed-in native smoke
# passed on exactly that commit (SHO-728).
#
# 2.7.6 shipped from `main` with green CI and could not sign in at all: the
# only workflow that launches the binary never signed in, and the nightly iOS
# lane had been red for a month. So the production OTA and store-submit jobs now
# ask this script first. If nobody ran the smoke for the SHA, it dispatches one
# (both lanes, real simulator/emulator, minted account) and waits for it.
#
#   scripts/ci/require-native-smoke.sh <sha> [timeout-minutes]
#
# Needs `GH_TOKEN` with `actions: write` (dispatch) and `contents: read`.
set -euo pipefail

SHA="${1:?usage: require-native-smoke.sh <sha> [timeout-minutes]}"
TIMEOUT_MIN="${2:-150}"
WORKFLOW="native-smoke.yml"
REPO="${GITHUB_REPOSITORY:?set GITHUB_REPOSITORY}"
DEADLINE=$(( $(date +%s) + TIMEOUT_MIN * 60 ))

runs() {
  gh run list --repo "$REPO" --workflow "$WORKFLOW" --commit "$SHA" \
    --limit 20 --json databaseId,status,conclusion,createdAt,url 2>/dev/null || echo '[]'
}

green_count() {
  runs | jq '[.[] | select(.conclusion == "success")] | length'
}

unfinished_id() {
  runs | jq -r '[.[] | select(.status != "completed")] | sort_by(.createdAt) | first | .databaseId // empty'
}

if [ "$(green_count)" -gt 0 ]; then
  echo "native smoke already green on $SHA"
  exit 0
fi

ID="$(unfinished_id)"
if [ -z "$ID" ]; then
  echo "no native smoke on $SHA yet — dispatching $WORKFLOW"
  gh workflow run "$WORKFLOW" --repo "$REPO" --ref "$SHA"
  for _ in $(seq 1 30); do
    sleep 10
    ID="$(unfinished_id)"
    [ -n "$ID" ] && break
  done
fi

if [ -z "$ID" ]; then
  echo "::error::could not start $WORKFLOW on $SHA"
  exit 1
fi

echo "waiting for native smoke run $ID on $SHA"
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  STATUS="$(runs | jq -r --arg id "$ID" '.[] | select((.databaseId|tostring) == $id) | .status')"
  CONCLUSION="$(runs | jq -r --arg id "$ID" '.[] | select((.databaseId|tostring) == $id) | .conclusion')"
  if [ "$STATUS" = "completed" ]; then
    if [ "$CONCLUSION" = "success" ]; then
      echo "native smoke green on $SHA (run $ID)"
      exit 0
    fi
    echo "::error::native smoke on $SHA concluded '$CONCLUSION' (run $ID). Releases wait for a green signed-in native smoke."
    exit 1
  fi
  sleep 30
done

echo "::error::native smoke on $SHA did not finish within ${TIMEOUT_MIN}m (run $ID)"
exit 1

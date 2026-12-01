#!/usr/bin/env bash
# Wait for this tag's Publish SDK run to finish, before any release image pins
# its packages (SHO-647).
#
#   wait-for-sdk-publish.sh <tag> <sha>
#
# On the v2.7.0 tag, `deploy.yml`'s "Rebuild runtime images pinned to the
# release SDK" (run 46460535809) started while "Publish SDK" (run 46460534983,
# 16:19–16:29Z) was still running. `@shogo-ai/sdk@2.7.0`'s version document
# already answered 200, so the image build's readiness probe said go, but
# `sdk-2.7.0.tgz` 404'd until ~16:30Z and `@shogo-ai/{cli,agent,voice}@2.7.0`
# did not exist yet — `bun install` in docker/workspace-deps/Dockerfile failed
# and every prod job after it was skipped.
#
# `publish-sdk.yml` and `deploy.yml` both trigger independently on the `v*` tag
# push, so nothing ordered them. The stronger registry probe in
# scripts/materialize-runtime-template.ts covers the last few seconds of CDN
# lag; this covers the ten minutes of publishing in front of it. Both stay:
# the probe is defence in depth for anything else that pins a release SDK.
#
# The publish run is found by `head_sha=<sha>&event=push` and then filtered to
# `head_branch == <tag>`, so a re-run attempt of the same run is picked up (we
# read the run's current status each poll) and an unrelated push of the same
# commit cannot satisfy the gate.
#
# Tags that are not release tags (`vX.Y.Z`) have no publish to wait for: they
# exit 0 with a notice. Same for a repository dispatch that is not a tag push.
#
# Exit codes: 0 publish finished successfully (or nothing to wait for),
#             1 publish failed/was cancelled, or never ran.
#
# Env (defaults are the production values; the tests shorten the first two):
#   GITHUB_REPOSITORY             owner/repo (default shogo-labs/shogo-ai)
#   PUBLISH_WAIT_POLL_SECONDS     poll interval (default 20)
#   PUBLISH_WAIT_FIND_SECONDS     how long to wait for the run to appear (600)
#   PUBLISH_WAIT_TIMEOUT_SECONDS  overall cap (2400; the job also caps at 45 min)
#   GH_TOKEN                      set by the workflow (actions: read is enough)

set -uo pipefail

TAG="${1:?usage: wait-for-sdk-publish.sh <tag> <sha>}"
SHA="${2:?usage: wait-for-sdk-publish.sh <tag> <sha>}"

REPO="${GITHUB_REPOSITORY:-shogo-labs/shogo-ai}"
WORKFLOW="${PUBLISH_WORKFLOW:-publish-sdk.yml}"
POLL_SECONDS="${PUBLISH_WAIT_POLL_SECONDS:-20}"
FIND_SECONDS="${PUBLISH_WAIT_FIND_SECONDS:-600}"
WAIT_SECONDS="${PUBLISH_WAIT_TIMEOUT_SECONDS:-2400}"

if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "::notice::${TAG} is not a release tag (vX.Y.Z) — there is no SDK publish to wait for"
  exit 0
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "::error::gh is not installed; cannot wait for the ${TAG} Publish SDK run"
  exit 1
fi

now() { date +%s; }
FIND_DEADLINE=$(( $(now) + FIND_SECONDS ))
WAIT_DEADLINE=$(( $(now) + WAIT_SECONDS ))

# Newest push run of the publish workflow for <tag> at <sha>, as five
# unit-separator-joined fields: `<id> <status> <conclusion> <html_url>
# <attempt>`. A unit separator (not a tab) because `read` collapses consecutive
# tab fields, which silently shifts an empty conclusion into the URL. Empty when
# there is no such run.
find_run() {
  local json
  if ! json="$(gh api "repos/${REPO}/actions/workflows/${WORKFLOW}/runs?head_sha=${SHA}&event=push&per_page=100" 2>&1)"; then
    # stderr, so a transient API failure never lands in the run fields.
    echo "::warning::could not list ${WORKFLOW} runs for ${SHA}: ${json}" >&2
    return 1
  fi
  printf '%s' "$json" | jq -r --arg tag "$TAG" '
    [ .workflow_runs[]? | select(.head_branch == $tag) ]
    | sort_by(.created_at)
    | last
    | if . == null then "" else [ .id, .status, (.conclusion // ""), .html_url, (.run_attempt // 1) ] | map(tostring) | join("\u001f") end
  '
}

RUN=""
while [ -z "$RUN" ]; do
  RUN="$(find_run)" || RUN=""
  if [ -n "$RUN" ]; then break; fi
  if [ "$(now)" -ge "$FIND_DEADLINE" ]; then
    echo "::error::No ${WORKFLOW} push run for tag ${TAG} at ${SHA} in ${REPO} after ${FIND_SECONDS}s. The release cannot pin an SDK its own tag never published — check that ${WORKFLOW} triggered for ${TAG} (a failed/skipped dispatch does not publish), then re-run this deploy's failed jobs."
    exit 1
  fi
  echo "waiting for ${WORKFLOW} run for ${TAG} (${SHA}) to appear — retrying in ${POLL_SECONDS}s"
  sleep "$POLL_SECONDS"
done

RUN_ID=""
RUN_STATUS=""
RUN_CONCLUSION=""
RUN_URL=""
RUN_ATTEMPT=""

IFS=$'\x1f' read -r RUN_ID RUN_STATUS RUN_CONCLUSION RUN_URL RUN_ATTEMPT <<<"$RUN"
echo "::notice::${WORKFLOW} run ${RUN_ID} (attempt ${RUN_ATTEMPT}) for ${TAG}: ${RUN_URL}"

while :; do
  [ "$RUN_STATUS" = "completed" ] && break

  if [ "$(now)" -ge "$WAIT_DEADLINE" ]; then
    echo "::error::${WORKFLOW} run ${RUN_ID} for ${TAG} is still '${RUN_STATUS}' after ${WAIT_SECONDS}s: ${RUN_URL}. The release runtime rebuild pins this tag's @shogo-ai/* packages, so it cannot start until the publish finishes."
    exit 1
  fi

  sleep "$POLL_SECONDS"
  POLL="$(find_run)" || POLL=""
  # A re-run attempt replaces the same run id in place; read its current state
  # again rather than trusting the first snapshot.
  if [ -n "$POLL" ]; then
    IFS=$'\x1f' read -r RUN_ID RUN_STATUS RUN_CONCLUSION RUN_URL RUN_ATTEMPT <<<"$POLL"
  fi
done

if [ "$RUN_CONCLUSION" = "success" ]; then
  echo "${WORKFLOW} run ${RUN_ID} for ${TAG} finished successfully — ${TAG}'s @shogo-ai/* packages are on npm"
  {
    echo "## SDK publish gate"
    echo ""
    echo "| Tag | Publish run | Conclusion |"
    echo "|---|---|---|"
    echo "| \`${TAG}\` | [${RUN_ID}](${RUN_URL}) | \`${RUN_CONCLUSION}\` |"
  } >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
fi

echo "::error::${WORKFLOW} run ${RUN_ID} for ${TAG} finished '${RUN_CONCLUSION}': ${RUN_URL}. A runtime image pinned to ${TAG#v} cannot install while the tag's @shogo-ai/* packages are not all on npm. Re-run ${WORKFLOW}'s failed job for ${TAG}, then re-run this deploy's failed jobs."
exit 1

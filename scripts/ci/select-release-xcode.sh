#!/usr/bin/env bash
# =============================================================================
# select-release-xcode.sh — the one place the iOS release toolchain is chosen
# =============================================================================
# SHO-730: 2.7.6 (1025) and 2.7.7 (1028) were built on the `xcode-27` runner
# with Xcode 27 / the iOS 27 SDK while the app still uses the app-delegate
# window instead of the UIScene lifecycle. UIKit traps at launch on iOS 27 in
# _UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption, before JS or
# Sentry can start. Apple accepts the iOS 26 SDK until April 2027, so the
# release stays on the newest Xcode 26.x until UIScene adoption lands.
#
# ios.yml (what ships) and native-smoke.yml (the gate that launches it) both
# call this script, so the gate can never be built or booted with a different
# toolchain than the release again.
#
# Env:
#   RELEASE_XCODE_MAJOR     required Xcode major version (default 26)
#   XCODE_APPLICATIONS_DIR  directory holding Xcode*.app (default /Applications)
#
# Side effects on a runner:
#   sudo xcode-select --switch <developer_dir>
#   DEVELOPER_DIR appended to $GITHUB_ENV (when set)
#   outputs appended to $GITHUB_OUTPUT (when set) and printed:
#     xcode_app, developer_dir, xcode_version, xcode_major,
#     ios_sdk_version, ios_sdk_major, expected_dtsdk, expected_dtxcode_major
#
# Fails (exit 1) when no Xcode of the required major is installed, or when the
# selected Xcode's iphoneos SDK is not the same major.
# =============================================================================
set -euo pipefail

REQUIRED_MAJOR="${RELEASE_XCODE_MAJOR:-26}"
INSTALL_DIR="${XCODE_APPLICATIONS_DIR:-/Applications}"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

emit() {
  echo "$1"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "$1" >> "$GITHUB_OUTPUT"
  fi
}

fail() {
  # $1 = title, $2 = message, rest = extra lines
  local title="$1" message="$2"
  shift 2
  echo "::error title=${title}::${message}"
  for line in "$@"; do
    echo "$line"
  done
  exit 1
}

shopt -s nullglob
CANDIDATES=("$INSTALL_DIR"/Xcode*.app)
shopt -u nullglob
if [ ${#CANDIDATES[@]} -eq 0 ]; then
  fail "No Xcode installed" "No Xcode*.app found in $INSTALL_DIR"
fi

# Version of one Xcode.app, via xcodebuild itself. Captured to a file rather
# than piped: `xcodebuild -version | head -1` aborts with SIGPIPE / exit 134 on
# Xcode 26.x runners.
version_of() {
  local app="$1"
  DEVELOPER_DIR="$app/Contents/Developer" xcodebuild -version >"$WORK/version.txt" 2>/dev/null || return 1
  awk 'NR==1 { print $2 }' "$WORK/version.txt"
}

AVAILABLE=()
BEST_APP=""
BEST_VERSION=""
for app in "${CANDIDATES[@]}"; do
  version="$(version_of "$app" || true)"
  if [ -z "$version" ]; then
    AVAILABLE+=("  $(basename "$app") — not a usable Xcode")
    continue
  fi
  AVAILABLE+=("  $(basename "$app") — Xcode $version")
  if [ "${version%%.*}" != "$REQUIRED_MAJOR" ]; then
    continue
  fi
  if [ -z "$BEST_VERSION" ]; then
    BEST_APP="$app"
    BEST_VERSION="$version"
  elif [ "$(printf '%s\n%s\n' "$BEST_VERSION" "$version" | sort -V | tail -1)" = "$version" ]; then
    BEST_APP="$app"
    BEST_VERSION="$version"
  fi
done

echo "Available Xcode installations in $INSTALL_DIR:"
printf '%s\n' "${AVAILABLE[@]}"

if [ -z "$BEST_APP" ]; then
  fail "No Xcode ${REQUIRED_MAJOR}.x installed" \
    "Xcode ${REQUIRED_MAJOR}.x is required (SHO-730: built with the iOS 27 SDK without UIScene adoption, the app traps at launch on iOS 27)." \
    "Install the newest Xcode ${REQUIRED_MAJOR}.x on this runner, or set RELEASE_XCODE_MAJOR if the app adopted the UIScene lifecycle." \
    "${AVAILABLE[@]}"
fi

DEVELOPER_DIR="$BEST_APP/Contents/Developer"
export DEVELOPER_DIR

sudo xcode-select --switch "$DEVELOPER_DIR"

XCODE_MAJOR="${BEST_VERSION%%.*}"
IOS_SDK_VERSION="$(xcrun --sdk iphoneos --show-sdk-version)"
IOS_SDK_MAJOR="${IOS_SDK_VERSION%%.*}"

if [ "$IOS_SDK_MAJOR" != "$REQUIRED_MAJOR" ]; then
  fail "iOS SDK major is wrong" \
    "Selected $(basename "$BEST_APP") (Xcode $BEST_VERSION) reports iphoneos SDK $IOS_SDK_VERSION; ${REQUIRED_MAJOR}.x is required." \
    "${AVAILABLE[@]}"
fi

echo "Selected $(basename "$BEST_APP") — Xcode $BEST_VERSION, iOS SDK $IOS_SDK_VERSION"

emit "xcode_app=$BEST_APP"
emit "developer_dir=$DEVELOPER_DIR"
emit "xcode_version=$BEST_VERSION"
emit "xcode_major=$XCODE_MAJOR"
emit "ios_sdk_version=$IOS_SDK_VERSION"
emit "ios_sdk_major=$IOS_SDK_MAJOR"
# Info.plist of a built app carries DTSDKName = iphoneos<SDK version>, and
# DTXcode whose leading digits are the Xcode major. ios.yml asserts both on the
# IPA against these values.
emit "expected_dtsdk=iphoneos${IOS_SDK_VERSION}"
emit "expected_dtxcode_major=${XCODE_MAJOR}"

if [ -n "${GITHUB_ENV:-}" ]; then
  echo "DEVELOPER_DIR=$DEVELOPER_DIR" >>"$GITHUB_ENV"
fi

#!/usr/bin/env bash
# Export the Shogo buddy set from the asset package's source clips.
#
#   ./export.sh <source-clips dir> [assets/buddy dir]
#
# <source-clips dir> is the `source-clips/` folder of `shogo-buddy-complete.zip`
# (12 presets x 8 clips). It is not in this repo: the package is 213 MB and only
# the derived WebPs are committed. Ask Shogo for the zip if you need to re-export.
#
# Output per preset, in the app's asset folder:
#   <preset>/<anim>.webp   256 px, transparent, looping  (8 per preset)
#   <preset>/still.webp    resting pose, 256 px, for reduced motion
#   <preset>/avatar.webp   128 px head crop, for list avatars
#
# Notes:
#   * `--lossy 0` is required: the package's `bin/gifsicle` is a Linux binary and
#     dies with `Exec format error` on macOS. Without it, clip2gif also emits GIFs
#     we do not need, so only the .webp is kept.
#   * One clip takes ~45 s, so the 96 clips run in parallel (JOBS, default 10)
#     and the whole export lands in ~11 minutes on an 18-core Mac.
#   * Re-running is cheap: a preset whose .webp files already exist is skipped.
set -euo pipefail

SRC=${1:?usage: export.sh <source-clips dir> [assets/buddy dir]}
OUT=${2:-"$(cd "$(dirname "$0")/../.." && pwd)/assets/buddy"}
JOBS=${JOBS:-10}
HERE=$(cd "$(dirname "$0")" && pwd)

for bin in python3 ffmpeg; do
  command -v "$bin" >/dev/null || { echo "missing $bin" >&2; exit 1; }
done
python3 -c 'import numpy, scipy, PIL' 2>/dev/null || {
  echo "missing python deps: pip3 install --user pillow numpy scipy" >&2
  exit 1
}

CROP="--crop 180 560 520"
mkdir -p "$OUT"

export_anim() {
  local clip=$1 preset anim
  preset=$(basename "$(dirname "$clip")")
  anim=$(basename "$clip" .mp4)
  [ -s "$OUT/$preset/$anim.webp" ] && return 0
  mkdir -p "$OUT/$preset"
  if ! python3 "$HERE/clip2gif.py" "$clip" "$OUT/$preset" "$anim" $CROP --lossy 0 >/dev/null; then
    echo "FAIL $preset/$anim" >&2
    return 1
  fi
  rm -f "$OUT/$preset/$anim"*.gif
}

running=0
for clip in "$SRC"/*/*.mp4; do
  export_anim "$clip" &
  running=$((running + 1))
  if [ "$running" -ge "$JOBS" ]; then wait; running=0; fi
done
wait

python3 "$HERE/stills.py" "$OUT"
python3 "$HERE/check_edges.py" "$OUT"
echo "exported $(find "$OUT" -name '*.webp' | wc -l | tr -d ' ') files, $(du -sh "$OUT" | cut -f1)"

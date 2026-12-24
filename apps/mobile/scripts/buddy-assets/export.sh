#!/usr/bin/env bash
# Export the Shogo buddy set from the asset package's source clips.
#
#   ./export.sh <source-clips dir> [assets/buddy dir]
#
# <source-clips dir> is the `source-clips/` folder of `shogo-buddy-complete.zip`
# (13 presets x 8 clips). It is not in this repo: the package is 213 MB and only
# the derived WebPs are committed. Ask Shogo for the zip if you need to re-export.
#
# Output per preset, in the app's asset folder:
#   <preset>/<anim>.webp   SIZE px (1080), transparent, looping  (8 per preset)
#   <preset>/still.webp    resting pose at SIZE px, for reduced motion
#   <preset>/avatar.webp   256 px head crop, for list avatars
#
# By default only the main buddy (`classic`) is exported (SHO-646): it is the one the
# app and shogo.ai show large. The other 12 presets ship a 512 px export (SIZE=512), so the
# 150 px picker stage on shogo.ai is still sharp at 3x; PRESETS="classic fox ..." picks which
# presets to (re-)export.
#
# Notes:
#   * `--lossy 0` is required: the package's `bin/gifsicle` is a Linux binary and
#     dies with `Exec format error` on macOS. Without it, clip2gif also emits GIFs
#     we do not need, so only the .webp is kept.
#   * One clip takes ~5 min at 1080 px (GPU upscale + keying at the 2080 px crop), JOBS
#     (default 4) run at once: the 8 classic clips take about 10 min on an M5 Max.
#   * The clips are 360p, so every frame is upscaled 4x with Real-ESRGAN first (SR=path to
#     realesrgan-ncnn-vulkan, from the v0.2.5.0 release of xinntao/Real-ESRGAN, models/ next to
#     it). Without it the set is a 360p blur at 2x screens. The GPU pass is ~40 s a clip. SR may
#     stay empty only when the source clip is already at least SIZE wide (a 720p render); anything
#     narrower without it is refused below rather than shipped blurry.
#   * A clip whose .webp already exists is skipped: export into an empty folder, or
#     delete the preset's folder first.
set -euo pipefail

SRC=${1:?usage: export.sh <source-clips dir> [assets/buddy dir]}
OUT=${2:-"$(cd "$(dirname "$0")/../.." && pwd)/assets/buddy"}
JOBS=${JOBS:-4}
SR=${SR:-}
SIZE=${SIZE:-1080}
# presets to export; the others in OUT are left as they are
PRESETS=${PRESETS-classic}
QUALITY=${QUALITY:-82}
# frames per second kept from the source clip; the package's clips are cut for 12
FPS=${FPS:-12}
HERE=$(cd "$(dirname "$0")" && pwd)

for bin in python3 ffmpeg; do
  command -v "$bin" >/dev/null || { echo "missing $bin" >&2; exit 1; }
done
python3 -c 'import numpy, scipy, PIL' 2>/dev/null || {
  echo "missing python deps: pip3 install --user pillow numpy scipy" >&2
  exit 1
}

CROP=${CROP:-"--crop 180 560 520"}

# An empty SR means "no upscale", which is only honest when the source already meets SIZE.
if [ -z "$SR" ]; then
  probe=$(find "$SRC" -name '*.mp4' -print -quit)
  width=$(ffprobe -v error -select_streams v:0 -show_entries stream=width -of default=nw=1:nk=1 "$probe" 2>/dev/null || echo 0)
  if [ "${width:-0}" -lt "$SIZE" ]; then
    echo "SR is empty but $probe is ${width:-unknown} px wide (SIZE=$SIZE): pass SR=<realesrgan-ncnn-vulkan> or a SIZE the clip already meets" >&2
    exit 1
  fi
fi

mkdir -p "$OUT"

export_anim() {
  local clip=$1 preset anim
  preset=$(basename "$(dirname "$clip")")
  anim=$(basename "$clip" .mp4)
  [ -s "$OUT/$preset/$anim.webp" ] && return 0
  mkdir -p "$OUT/$preset"
  if ! python3 "$HERE/clip2gif.py" "$clip" "$OUT/$preset" "$anim" $CROP --lossy 0 \
      --sr "$SR" --size "$SIZE" --quality "$QUALITY" --fps "$FPS" --webp-only >/dev/null; then
    echo "FAIL $preset/$anim" >&2
    return 1
  fi
  rm -f "$OUT/$preset/$anim"*.gif
}

running=0
for clip in "$SRC"/*/*.mp4; do
  if [ -n "${PRESETS:-}" ]; then
    case " $PRESETS " in *" $(basename "$(dirname "$clip")") "*) ;; *) continue ;; esac
  fi
  export_anim "$clip" &
  running=$((running + 1))
  if [ "$running" -ge "$JOBS" ]; then wait; running=0; fi
done
wait

python3 "$HERE/stills.py" "$OUT"
python3 "$HERE/check_edges.py" "$OUT" $PRESETS
echo "exported $(find "$OUT" -name '*.webp' | wc -l | tr -d ' ') files, $(du -sh "$OUT" | cut -f1)"

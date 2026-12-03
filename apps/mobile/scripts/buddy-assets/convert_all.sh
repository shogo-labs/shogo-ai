#!/bin/bash
# usage: convert_all.sh preset [preset...]
# -> animations/<preset>/<anim>.gif, 256px, on the default studio backdrop
cd "$(dirname "$0")/.." || exit 1
IN=clips; [ -d source-clips ] && IN=source-clips
for p in "$@"; do for a in idle busy needs-you celebrate uh-oh surprised love sleeping; do
  [ -f "$IN/$p/$a.mp4" ] || { echo "MISSING $p/$a"; continue; }
  python3 tools/clip2gif.py "$IN/$p/$a.mp4" "animations/$p" "$a" --crop 180 560 520 --plain \
    | sed "s/^/$p /" || echo "FAIL $p/$a"
done; done
